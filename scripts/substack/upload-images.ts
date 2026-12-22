import fs from 'node:fs';
import path from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import type { Logger } from './logger';
import type { SubstackClient, UploadedImage, UploadImageInput } from './types/substack';

export class AssetError extends Error {
  readonly source: string;
  constructor(source: string, message: string) {
    super(`Asset error (${source}): ${message}`);
    this.name = 'AssetError';
    this.source = source;
  }
}

export interface ResolvedImageAsset {
  src: string;
  alt: string;
  width?: number;
  height?: number;
  bytes?: number;
  mimeType?: string;
  uploaded: boolean;
}

export interface ImageAssetResolver {
  resolveImage(rawSrc: string, alt: string, articleFilePath: string): Promise<ResolvedImageAsset>;
  resolveDiagram(diagramType: 'd2', articleSlug: string): Promise<ResolvedImageAsset | null>;
}

const SUPPORTED_MIME_BY_EXT: Record<string, UploadImageInput['mimeType']> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB safety ceiling

export function isExternalHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export function validateExternalUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AssetError(raw, 'Malformed URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AssetError(raw, `Unsupported URL protocol "${parsed.protocol}". Only http/https allowed.`);
  }
  return parsed.toString();
}

/**
 * Safely resolves a local image reference against either `public/` (for root-relative `/images/...`)
 * or the article's directory (for relative `./img.png`), rejecting any path traversal outside `repoRoot`.
 */
export function resolveSafeLocalPath(
  rawSrc: string,
  articleFilePath: string,
  repoRoot: string
): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSrc.split(/[?#]/)[0]);
  } catch {
    throw new AssetError(rawSrc, 'Invalid URL encoding in image path.');
  }

  if (decoded.includes('\0')) {
    throw new AssetError(rawSrc, 'Null byte in image path.');
  }

  const absRoot = path.resolve(repoRoot);
  const publicDir = path.join(absRoot, 'public');
  let candidate: string;

  if (decoded.startsWith('/')) {
    candidate = path.resolve(publicDir, decoded.replace(/^\/+/, ''));
  } else {
    candidate = path.resolve(path.dirname(path.resolve(articleFilePath)), decoded);
  }

  const isInsideRoot =
    candidate === absRoot || candidate.startsWith(absRoot + path.sep);
  if (!isInsideRoot) {
    throw new AssetError(rawSrc, 'Path traversal outside repository root is forbidden.');
  }

  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    throw new AssetError(rawSrc, `Local image file not found at "${path.relative(absRoot, candidate)}".`);
  }

  return candidate;
}

export function rasterizeSvgToPng(svgBytes: Buffer, width = 1456): {
  png: Uint8Array;
  width: number;
  height: number;
} {
  const resvg = new Resvg(svgBytes, {
    background: '#fcfcfb',
    fitTo: { mode: 'width', value: width },
  });
  const rendered = resvg.render();
  return {
    png: new Uint8Array(rendered.asPng()),
    width: rendered.width,
    height: rendered.height,
  };
}

export function createImageAssetResolver(options: {
  repoRoot: string;
  client?: SubstackClient;
  dryRun: boolean;
  logger: Logger;
}): ImageAssetResolver {
  const { repoRoot, client, dryRun, logger } = options;
  const uploadCache = new Map<string, ResolvedImageAsset>();

  const loadAndPrepareFile = (absPath: string, rawSrc: string): {
    data: Uint8Array;
    mimeType: UploadImageInput['mimeType'];
    filename: string;
    width?: number;
    height?: number;
  } => {
    const ext = path.extname(absPath).toLowerCase();
    const stat = fs.statSync(absPath);
    if (stat.size === 0) {
      throw new AssetError(rawSrc, 'Image file is empty.');
    }
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new AssetError(rawSrc, `Image exceeds maximum size (${MAX_IMAGE_BYTES} bytes).`);
    }

    if (ext === '.svg') {
      const svgBuf = fs.readFileSync(absPath);
      const { png, width, height } = rasterizeSvgToPng(svgBuf, 1456);
      const base = path.basename(absPath, '.svg');
      return {
        data: png,
        mimeType: 'image/png',
        filename: `${base}.png`,
        width,
        height,
      };
    }

    const mimeType = SUPPORTED_MIME_BY_EXT[ext];
    if (!mimeType) {
      throw new AssetError(
        rawSrc,
        `Unsupported image format "${ext || 'unknown'}". Supported: png, jpg, jpeg, gif, webp, svg.`
      );
    }

    const data = new Uint8Array(fs.readFileSync(absPath));
    return {
      data,
      mimeType,
      filename: path.basename(absPath),
    };
  };

  const uploadLocalPath = async (
    absPath: string,
    rawSrc: string,
    alt: string
  ): Promise<ResolvedImageAsset> => {
    const cached = uploadCache.get(absPath);
    if (cached) {
      return { ...cached, alt };
    }

    const prepared = loadAndPrepareFile(absPath, rawSrc);

    if (dryRun || !client) {
      const rel = path.relative(repoRoot, absPath).replace(/\\/g, '/');
      const previewAsset: ResolvedImageAsset = {
        src: `[dry-run-upload:${rel}]`,
        alt,
        width: prepared.width,
        height: prepared.height,
        bytes: prepared.data.byteLength,
        mimeType: prepared.mimeType,
        uploaded: false,
      };
      uploadCache.set(absPath, previewAsset);
      return previewAsset;
    }

    logger.debug(`Uploading image "${prepared.filename}" (${prepared.data.byteLength} bytes)...`);
    let uploaded: UploadedImage;
    try {
      uploaded = await client.uploadImage({
        data: prepared.data,
        mimeType: prepared.mimeType,
        filename: prepared.filename,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new AssetError(rawSrc, `Upload to Substack failed: ${msg}`);
    }

    const resolved: ResolvedImageAsset = {
      src: uploaded.url,
      alt,
      width: uploaded.width ?? prepared.width,
      height: uploaded.height ?? prepared.height,
      bytes: uploaded.bytes ?? prepared.data.byteLength,
      mimeType: uploaded.contentType ?? prepared.mimeType,
      uploaded: true,
    };
    uploadCache.set(absPath, resolved);
    return resolved;
  };

  return {
    async resolveImage(rawSrc, alt, articleFilePath) {
      const trimmed = rawSrc.trim();
      if (!trimmed) {
        throw new AssetError(rawSrc, 'Empty image source.');
      }

      // Reject dangerous URI schemes explicitly
      if (/^(javascript|data|vbscript|file):/i.test(trimmed)) {
        throw new AssetError(trimmed, 'Unsafe image URI protocol rejected.');
      }

      if (isExternalHttpUrl(trimmed)) {
        const validated = validateExternalUrl(trimmed);
        return {
          src: validated,
          alt,
          uploaded: false,
        };
      }

      const absPath = resolveSafeLocalPath(trimmed, articleFilePath, repoRoot);
      return uploadLocalPath(absPath, trimmed, alt);
    },

    async resolveDiagram(diagramType, articleSlug) {
      if (diagramType !== 'd2') return null;
      const svgPath = path.resolve(repoRoot, 'public/images/d2.svg');
      if (!fs.existsSync(svgPath)) {
        logger.warn(`Diagram source public/images/d2.svg not found for "${articleSlug}"; using link fallback.`);
        return null;
      }
      return uploadLocalPath(
        svgPath,
        '/images/d2.svg',
        `Static diagram for ${articleSlug}`
      );
    },
  };
}
