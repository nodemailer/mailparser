import he from 'he';
import libmime from 'libmime';
import addressparser from 'nodemailer/lib/addressparser';
import punycode from 'punycode.js';
import type { AddressObject, EmailAddress, ParseAddressHeaderOptions } from './types.js';

// An RFC 2047 encoded word
const ENCODED_WORD = /[=]\?[^?]+\?[BbQq]\?[^?]*\?[=]/;

// RFC 1035 2.3.4 allows 255 octets on the wire, which is 253 characters in text form
const MAX_DOMAIN_LENGTH = 253;

/**
 * Converts the punycode labels of a domain name to Unicode. Anything too long to be a domain name
 * is returned as is, the time the conversion takes grows with the square of the length.
 */
function domainToUnicode(domain: string): string {
    if (domain.length > MAX_DOMAIN_LENGTH) {
        return domain;
    }
    try {
        // DNS labels are case-insensitive, but the decoder only recognizes a lowercase
        // "xn--" prefix, so an uppercase label is lowercased before it is decoded
        return punycode.toUnicode(
            domain
                .split('.')
                .map(label => (/^xn--/i.test(label) ? label.toLowerCase() : label))
                .join('.')
        );
    } catch {
        // Not a valid punycode string; keep as is
        return domain;
    }
}

/**
 * Decodes the addresses addressparser produced, in place: encoded words in display names, an
 * internationalized (punycode) domain, and the members of a group.
 *
 * @internal
 */
export function decodeAddresses(addresses: EmailAddress[], decoder: { decodeWords(str: string): string } = libmime, decodePunycode = true): void {
    for (let address of addresses) {
        address.name = (address.name || '').toString().trim();

        // An encoded word decodes into the display name and nothing else, whatever it
        // decodes to. RFC 2047 section 5 keeps encoded words out of the addr-spec, so a
        // name that decodes to "CEO" <ceo@bank.com> is still only a name: parsing it
        // again would report an address the header never carried
        if (address.name) {
            try {
                address.name = decoder.decodeWords(address.name);
            } catch {
                //ignore, keep as is
            }
        }
        // Security fix: detect RFC 2047 encoded-words in the address field.
        // Per RFC 2047 Section 5, encoded-words MUST NOT appear in addr-spec.
        // If found, decode and validate; reject if result is not a simple local@domain.
        if (address.address && ENCODED_WORD.test(address.address)) {
            try {
                let decodedAddr = decoder.decodeWords(address.address);
                if (/^[^\s@]+@[^\s@]+$/.test(decodedAddr) && !/[=]\?/.test(decodedAddr)) {
                    address.address = decodedAddr;
                } else {
                    address.address = '';
                }
            } catch {
                address.address = '';
            }
        }
        if (decodePunycode && address.address) {
            let domainStart = address.address.lastIndexOf('@') + 1;
            let domain = address.address.slice(domainStart);
            // a punycode label can sit anywhere in the domain, not only right after the "@"
            if (/(^|\.)xn--/i.test(domain)) {
                address.address = address.address.slice(0, domainStart) + domainToUnicode(domain);
            }
        }
        if (address.group) {
            decodeAddresses(address.group, decoder, decodePunycode);
        }
    }
}

/**
 * Formats parsed addresses for an HTML context, every value HTML-escaped.
 *
 * @internal
 */
export function formatAddressesHTML(value: EmailAddress | EmailAddress[]): string {
    let formatSingleLevel = (addresses: EmailAddress[]): string =>
        addresses
            .map(address => {
                let str = '<span class="mp_address_group">';
                if (address.name) {
                    str += '<span class="mp_address_name">' + he.encode(address.name) + (address.group ? ': ' : '') + '</span>';
                }
                if (address.address) {
                    let link = '<a href="mailto:' + he.encode(address.address) + '" class="mp_address_email">' + he.encode(address.address) + '</a>';
                    if (address.name) {
                        str += ' &lt;' + link + '&gt;';
                    } else {
                        str += link;
                    }
                }
                if (address.group) {
                    str += formatSingleLevel(address.group) + ';';
                }
                return str + '</span>';
            })
            .join(', ');
    return formatSingleLevel(([] as EmailAddress[]).concat(value || []));
}

/**
 * Formats parsed addresses as plain text, display names quoted.
 *
 * @internal
 */
export function formatAddressesText(value: EmailAddress | EmailAddress[]): string {
    let formatSingleLevel = (addresses: EmailAddress[]): string =>
        addresses
            .map(address => {
                let str = '';
                if (address.name) {
                    // a quoted-string, so a quote or backslash inside the name is escaped
                    str += `"${address.name.replace(/["\\]/g, '\\$&')}"` + (address.group ? ': ' : '');
                }
                if (address.address) {
                    let link = address.address;
                    if (address.name) {
                        str += ' <' + link + '>';
                    } else {
                        str += link;
                    }
                }
                if (address.group) {
                    str += formatSingleLevel(address.group) + ';';
                }
                return str;
            })
            .join(', ');
    return formatSingleLevel(([] as EmailAddress[]).concat(value || []));
}

/**
 * Parses the value of an address header (`From`, `To`, `Cc`, `Reply-To` and the like) into the
 * {@link AddressObject} `MailParser` and `simpleParser` produce for one: display names have their
 * encoded words decoded, an internationalized (punycode) domain is decoded to Unicode (unless
 * `decodePunycode` is false), and an
 * address part that hides an encoded word is dropped unless it decodes to a plain `local@domain`
 * (RFC 2047 keeps encoded words out of the address, so `=?utf-8?B?...?=@example.com` naming
 * another address is not taken at its word).
 *
 * The value is the header value without the `Name:` prefix, as a string. Line folding may be left
 * in. Raw 8-bit bytes have to be decoded into the string first, eg. `buffer.toString('utf-8')`.
 * Several values (a header that occurs more than once) can be given as an array: each is parsed
 * on its own and the addresses are listed in order.
 *
 * @param value The header value, or several of them
 * @param options See {@link ParseAddressHeaderOptions}
 */
export function parseAddressHeader(value: string | string[] | null | undefined, options?: ParseAddressHeaderOptions): AddressObject {
    let addresses: EmailAddress[] = [];
    for (let entry of ([] as Array<string | null | undefined>).concat(value)) {
        if (typeof entry !== 'string' || !entry) {
            continue;
        }
        let parsed = addressparser(entry, { flatten: !!options?.flatten }) as unknown as EmailAddress[];
        decodeAddresses(parsed, libmime, options?.decodePunycode !== false);
        for (let address of parsed) {
            addresses.push(address);
        }
    }
    return withLazyFormats(addresses);
}

/**
 * The AddressObject for parsed addresses, with `html` and `text` built on first read: a caller
 * that only wants the addresses (eg. for an SMTP envelope) pays for neither. Both stay enumerable
 * and assignable, to read, compare, serialize and overwrite like the plain values they were.
 */
function withLazyFormats(addresses: EmailAddress[]): AddressObject {
    let html: string | undefined;
    let text: string | undefined;
    const result = { value: addresses } as AddressObject;
    Object.defineProperties(result, {
        html: {
            enumerable: true,
            get: () => (html ??= formatAddressesHTML(addresses)),
            set: value => {
                html = value;
            }
        },
        text: {
            enumerable: true,
            get: () => (text ??= formatAddressesText(addresses)),
            set: value => {
                text = value;
            }
        }
    });
    return result;
}
