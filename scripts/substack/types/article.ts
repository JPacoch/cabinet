export interface ArticleFrontmatter {
  title: string;
  type: string;
  date: Date;
  dateIso: string;
  readingTime: string;
  excerpt: string;
  summary?: string;
  tags: string[];
  featured: boolean;
  diagram?: 'd2';
  isDialogue: boolean;
  legacyUrl?: string;
}

export interface ParsedArticle {
  slug: string;
  filePath: string;
  canonicalUrl: string;
  frontmatter: ArticleFrontmatter;
  body: string;
  rawContent: string;
}

export interface ValidationIssue {
  field: string;
  message: string;
}

export class ArticleValidationError extends Error {
  readonly slug: string;
  readonly filePath: string;
  readonly issues: ValidationIssue[];

  constructor(slug: string, filePath: string, issues: ValidationIssue[]) {
    const summary = issues.map((i) => `${i.field}: ${i.message}`).join('; ');
    super(`Article validation failed for "${slug}" (${filePath}): ${summary}`);
    this.name = 'ArticleValidationError';
    this.slug = slug;
    this.filePath = filePath;
    this.issues = issues;
  }
}
