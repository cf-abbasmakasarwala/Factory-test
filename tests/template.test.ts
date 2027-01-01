import { describe, expect, it } from 'vitest';
import { extractPlaceholders, substitutePlaceholders } from '../src/template';

describe('template placeholder parsing and substitution', () => {
  it('extracts and substitutes placeholders', () => {
    const template = 'Service: {{service_name}}\nDate: {{date}}';
    expect(extractPlaceholders(template)).toEqual([
      { name: 'service_name', defaultValue: undefined },
      { name: 'date', defaultValue: undefined },
    ]);

    const values = new Map<string, string>([
      ['service_name', 'billing-api'],
      ['date', '2027-01-01'],
    ]);
    expect(substitutePlaceholders(template, values)).toBe('Service: billing-api\nDate: 2027-01-01');
  });

  it('deduplicates repeated placeholders', () => {
    const template = 'Deploy {{env}} -> verify {{env}} (fallback {{env:staging}})';
    expect(extractPlaceholders(template)).toEqual([{ name: 'env', defaultValue: 'staging' }]);

    const values = new Map<string, string>([['env', 'prod']]);
    expect(substitutePlaceholders(template, values)).toBe('Deploy prod -> verify prod (fallback prod)');
  });

  it('ignores malformed braces and spaces in placeholder names', () => {
    const template = '{{}} {{ unclosed {single} {{a b}} valid={{ok}}';
    expect(extractPlaceholders(template)).toEqual([{ name: 'ok', defaultValue: undefined }]);

    const values = new Map<string, string>([['ok', 'yes']]);
    expect(substitutePlaceholders(template, values)).toBe('{{}} {{ unclosed {single} {{a b}} valid=yes');
  });

  it('parses inline defaults including colons', () => {
    const template = 'URL: {{url:http://localhost:5173}} EmptyDefault: {{flag:}} Plain: {{plain}}';
    expect(extractPlaceholders(template)).toEqual([
      { name: 'url', defaultValue: 'http://localhost:5173' },
      { name: 'flag', defaultValue: '' },
      { name: 'plain', defaultValue: undefined },
    ]);

    expect(substitutePlaceholders(template, new Map())).toBe(
      'URL: http://localhost:5173 EmptyDefault:  Plain: ',
    );
  });

  it('falls back to default or empty string on empty values and substitutes in a single pass', () => {
    const template = 'A={{a:fallback}} B={{b}} C={{c}}';
    const values = new Map<string, string>([
      ['a', ''],
      ['b', ''],
      ['c', '{{a}}'],
    ]);
    const result = substitutePlaceholders(template, values);
    expect(result).toBe('A=fallback B= C={{a}}');
    expect(result).not.toContain('undefined');
  });

  it('handles __proto__, constructor, and prototype safely without mutating Object.prototype', () => {
    const template = '{{__proto__}} | {{constructor}} | {{prototype}}';
    expect(extractPlaceholders(template)).toEqual([
      { name: '__proto__', defaultValue: undefined },
      { name: 'constructor', defaultValue: undefined },
      { name: 'prototype', defaultValue: undefined },
    ]);

    const values = new Map<string, string>([
      ['__proto__', 'p-val'],
      ['constructor', 'c-val'],
      ['prototype', 'proto-val'],
    ]);
    expect(substitutePlaceholders(template, values)).toBe('p-val | c-val | proto-val');
    expect(substitutePlaceholders(template, new Map())).toBe(' |  | ');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('handles empty template, empty-name colons, and whitespace in names', () => {
    expect(extractPlaceholders('')).toEqual([]);
    expect(substitutePlaceholders('', new Map())).toBe('');

    const malformed = '{{:default}} {{a\nb}} {{a\tb}}';
    expect(extractPlaceholders(malformed)).toEqual([]);
    expect(substitutePlaceholders(malformed, new Map([['ignored', 'x']]))).toBe(malformed);
  });

  it('keeps first defined default across duplicate placeholders and handles Object.prototype method names', () => {
    const template = '{{env:staging}} / {{env:prod}} / {{toString}} / {{hasOwnProperty}}';
    expect(extractPlaceholders(template)).toEqual([
      { name: 'env', defaultValue: 'staging' },
      { name: 'toString', defaultValue: undefined },
      { name: 'hasOwnProperty', defaultValue: undefined },
    ]);
    expect(substitutePlaceholders(template, new Map())).toBe('staging / staging /  / ');
  });
});
