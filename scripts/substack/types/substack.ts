export interface ProseMirrorMark {
  type: 'strong' | 'em' | 'code' | 'strikethrough' | 'link';
  attrs?: Record<string, unknown>;
}

export interface ProseMirrorNode {
  type: string;
  text?: string;
  marks?: ProseMirrorMark[];
  attrs?: Record<string, unknown>;
  content?: ProseMirrorNode[];
}

export interface ProseMirrorDoc {
  type: 'doc';
  content: ProseMirrorNode[];
}

export interface SubstackByline {
  id: number;
  is_guest: boolean;
}

export interface CreateDraftInput {
  title: string;
  subtitle: string;
  body: ProseMirrorDoc;
  canonicalUrl: string;
  tags?: string[];
  audience?: 'everyone' | 'only_paid' | 'founding' | 'only_free';
  writeCommentPermissions?: 'everyone' | 'only_paid' | 'none';
}

export interface UpdateDraftInput {
  title: string;
  subtitle: string;
  body: ProseMirrorDoc;
  canonicalUrl: string;
  tags?: string[];
}

export interface SubstackDraft {
  id: string;
  title: string;
  subtitle?: string;
  slug?: string;
  isPublished: boolean;
  postDate?: string | null;
  draftUpdatedAt?: string | null;
  url?: string;
}

export interface SubstackPost {
  id: string;
  title: string;
  subtitle?: string;
  slug?: string;
  isPublished: boolean;
  postDate?: string | null;
  url?: string;
}

export interface UploadImageInput {
  data: Uint8Array;
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  filename: string;
}

export interface UploadedImage {
  url: string;
  width?: number;
  height?: number;
  bytes?: number;
  contentType?: string;
}

/**
 * Draft-only Substack client interface.
 * Intentionally omits publish(), prepublish(), schedule(), and email-sending methods.
 */
export interface SubstackClient {
  verifyAuth(): Promise<{ userId: number }>;
  createDraft(input: CreateDraftInput): Promise<SubstackDraft>;
  updateDraft(draftId: string, input: UpdateDraftInput): Promise<SubstackDraft>;
  getPost(postId: string): Promise<SubstackPost | null>;
  listDrafts(limit?: number): Promise<SubstackDraft[]>;
  uploadImage(input: UploadImageInput): Promise<UploadedImage>;
}
