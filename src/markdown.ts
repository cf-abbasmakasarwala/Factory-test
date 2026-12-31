import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt({
  html: false,
  linkify: false,
  typographer: false,
  breaks: false,
});

markdown.disable(['image']);
markdown.validateLink = (url: string): boolean => {
  const normalized = url.trim().toLowerCase();
  return !/^(javascript|vbscript|data|file):/.test(normalized);
};

export function renderMarkdown(source: string): string {
  return markdown.render(source ?? '');
}
