import type { ListHeaderEntry } from './types.js';

/**
 * Parses the value of a `List-*` header: URLs in angle brackets (RFC 2369), or an identifier in
 * angle brackets with a phrase in front of it (RFC 2919). None of these is an address, so the
 * address parser does not apply. A value without the brackets is read as well. When there are
 * several of a kind the last one is kept.
 *
 * @internal
 */
export function parseListValue(value: string): ListHeaderEntry {
    const response: ListHeaderEntry = {};

    const add = (text: string, bracketed: boolean): void => {
        if (/^https?:/i.test(text)) {
            response.url = text;
        } else if (/^mailto:/i.test(text)) {
            response.mail = text.slice(7);
        } else if (/^[^\s@]+@[^\s@]+$/.test(text)) {
            response.mail = text;
        } else if (text) {
            response[bracketed ? 'id' : 'name'] = text;
        }
    };

    const outside = value.replace(/<([^<>]*)>?/g, (match, text: string) => {
        // whitespace is no part of a URL, it is left behind by folding (RFC 2369 section 2)
        add(text.replace(/\s+/g, ''), true);
        return ',';
    });

    // a quoted phrase is kept as a whole, comments are left out. A quote that is never closed
    // runs to the end, so that every character is read once
    for (const [, quoted, plain] of outside.matchAll(/"((?:[^"\\]|\\.?)*)(?:"|$)|((?:[^",(<>]|\((?![^()]*\)))+)|\([^()]*\)/gs)) {
        add((quoted === undefined ? plain || '' : quoted.replace(/\\(.)/gs, '$1')).replace(/\s+/g, ' ').trim(), false);
    }

    return response;
}
