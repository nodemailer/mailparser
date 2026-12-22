import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { simpleParser } from '../src/index.js';
import { parseListValue } from '../src/list-header.js';

describe('List-* headers', () => {
    it('reads the URLs and identifiers of a header', () => {
        const cases: [string, object][] = [
            [
                '<mailto:leave@example.com?subject=x>, <https://example.com/u?a=1,2>',
                { mail: 'leave@example.com?subject=x', url: 'https://example.com/u?a=1,2' }
            ],
            ['<https://example.com/u>  <MAILTO:leave@example.com>', { url: 'https://example.com/u', mail: 'leave@example.com' }],
            ['<https://example.com/u/user@example.net>', { url: 'https://example.com/u/user@example.net' }],
            ['<https://example.com/\r\n folded>', { url: 'https://example.com/folded' }],
            ['https://example.com/list', { url: 'https://example.com/list' }],
            ['mailto:list@example.com', { mail: 'list@example.com' }],
            ['list@example.com', { mail: 'list@example.com' }],
            ['"A, \\"B\\" list" <list.example.com>', { name: 'A, "B" list', id: 'list.example.com' }],
            ['owner/repo <repo.owner.example.com>', { name: 'owner/repo', id: 'repo.owner.example.com' }],
            ['<list.example.com>', { id: 'list.example.com' }],
            ['NO (posting not allowed on this list)', { name: 'NO' }],
            ['<https://example.com/unclosed', { url: 'https://example.com/unclosed' }],
            ['<<https://example.com/>>', { url: 'https://example.com/' }],
            ['List-Unsubscribe=One-Click', { name: 'List-Unsubscribe=One-Click' }],
            ['', {}],
            ['<>, ()', {}]
        ];
        for (const [value, expected] of cases) {
            assert.deepEqual(parseListValue(value), expected, value);
        }
    });

    it('collects them into the list header', async () => {
        const mail = await simpleParser(
            'List-ID: News <news.example.com>\r\nList-Unsubscribe: <mailto:leave@example.com>,\r\n <https://example.com/leave>\r\nList-Post: <>\r\n\r\nx'
        );
        assert.deepEqual(mail.headers.get('list'), {
            id: { name: 'News', id: 'news.example.com' },
            unsubscribe: { mail: 'leave@example.com', url: 'https://example.com/leave' }
        });
    });

    it('reads hostile values in linear time', () => {
        const time = (value: string): number => {
            let best = Infinity;
            for (let i = 0; i < 3; i++) {
                const start = performance.now();
                parseListValue(value);
                best = Math.min(best, performance.now() - start);
            }
            return best;
        };
        for (const unit of ['<', '>', '"', '\\"', '\\', '(', ')', '(a', '<a', ' ', ',', '"a', 'a@', '<http:', '()']) {
            for (const prefix of ['', '"', '(', '<']) {
                const small = time(prefix + unit.repeat(20000));
                const large = time(prefix + unit.repeat(160000));
                assert.ok(large < Math.max(small, 1) * 30, `${JSON.stringify(prefix + unit)} ${small} ${large}`);
            }
        }
    });
});
