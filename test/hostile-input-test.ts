import { describe, it, test } from 'node:test';
import type { TestContext } from 'node:test';
import { simpleParser, MailParser } from '../src/index.js';
import { Readable } from 'node:stream';
import { parseDocument } from 'htmlparser2';

// a 1x1 PNG, only the content type matters for cid: inlining
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

function cidMessage(image: Buffer, references: number) {
    return [
        'Content-Type: multipart/related; boundary=rel',
        'Subject: cid test',
        '',
        '--rel',
        'Content-Type: text/html',
        '',
        '<p>' + '<img src="cid:img1">'.repeat(references) + '</p>',
        '--rel',
        'Content-Type: image/png',
        'Content-ID: <img1>',
        'Content-Transfer-Encoding: base64',
        '',
        image.toString('base64').replace(/.{76}/g, '$&\r\n'),
        '--rel--',
        ''
    ].join('\r\n');
}

function countOf(str: string, needle: string) {
    return str.split(needle).length - 1;
}

describe('cid inlining', () => {
    it('repeated references to a large image do not crash the process', (t: TestContext, done) => {
        // 1500 references to a 300 KB image used to build a ~600 MB string from
        // inside setImmediate, a RangeError nothing could catch
        let image = Buffer.alloc(300 * 1024, 7);
        let start = Date.now();
        simpleParser(cidMessage(image, 1500), (err, mail: any) => {
            t.assert.ifError(err);
            let dataUrlLength = ('data:image/png;base64,' + image.toString('base64')).length;
            let inlined = countOf(mail.html, 'data:image/png;base64,');
            t.assert.ok(inlined >= 1, 'first references are inlined');
            t.assert.strictEqual(inlined, Math.floor((20 * 1024 * 1024) / dataUrlLength));
            t.assert.strictEqual(inlined + countOf(mail.html, 'cid:img1'), 1500);
            t.assert.ok(Date.now() - start < 10000);
            done();
        });
    });

    it('maxInlinedImagesSize caps inlined bytes', (t: TestContext, done) => {
        let dataUrlLength = ('data:image/png;base64,' + PNG.toString('base64')).length;
        simpleParser(cidMessage(PNG, 5), { maxInlinedImagesSize: dataUrlLength * 2 + 1 }, (err, mail: any) => {
            t.assert.ifError(err);
            t.assert.strictEqual(countOf(mail.html, 'data:image/png;base64,'), 2);
            t.assert.strictEqual(countOf(mail.html, 'cid:img1'), 3);
            done();
        });
    });

    it('ordinary repeated references are all inlined', (t: TestContext, done) => {
        simpleParser(cidMessage(PNG, 5), (err, mail: any) => {
            t.assert.ifError(err);
            t.assert.strictEqual(countOf(mail.html, 'data:image/png;base64,'), 5);
            t.assert.strictEqual(countOf(mail.html, 'cid:'), 0);
            done();
        });
    });

    it('finding the images takes one pass over the attachments, however many links there are', async (t: TestContext) => {
        // 990 attachments and 100000 links used to be 99 million comparisons in one go
        let message = ['Content-Type: multipart/related; boundary=rel', '', '--rel', 'Content-Type: text/html', ''];
        message.push('<img src="cid:missing"><img src="cid:img7">'.repeat(500));
        for (let i = 0; i < 20; i++) {
            message.push('--rel', 'Content-Type: image/png', `Content-ID: <img${i}>`, '', 'x');
        }
        message.push('--rel--', '');

        let parser = new MailParser();
        parser.on('data', data => {
            if (data.type === 'attachment') {
                data.content.resume();
                data.release?.();
            }
        });
        await new Promise((resolve, reject) => {
            parser.on('end', resolve);
            parser.on('error', reject);
            parser.end(message.join('\r\n'));
        });

        let reads = 0;
        for (let attachment of parser.attachmentList) {
            let cid = attachment.cid;
            Object.defineProperty(attachment, 'cid', {
                get: () => {
                    reads++;
                    return cid;
                }
            });
        }
        let html = await new Promise((resolve, reject) => {
            parser.updateImageLinks(
                (attachment, callback) => callback(null, 'replaced'),
                (err, result) => (err ? reject(err) : resolve(result))
            );
        });

        t.assert.strictEqual(countOf(html as string, 'replaced'), 500);
        t.assert.strictEqual(countOf(html as string, 'cid:missing'), 500);
        t.assert.ok(reads <= 20 * 5, `${reads} reads of a Content-ID for 20 attachments`);
    });

    it('a Content-ID used twice means its first image, and replacements follow the HTML', async (t: TestContext) => {
        let part = (type: string, cid: string, filename: string) => ['--rel', `Content-Type: ${type}; name=${filename}`, `Content-ID: <${cid}>`, '', 'x'];
        let message = [
            ...['Content-Type: multipart/related; boundary=rel', '', '--rel', 'Content-Type: text/html', ''],
            '<img src="cid:b"><img src="cid:a"><img src="cid:b"><a href="cid:doc">x</a>',
            ...part('application/pdf', 'a', 'not-an-image.pdf'),
            ...part('image/png', 'a', 'first-a.png'),
            ...part('image/png', 'a', 'second-a.png'),
            ...part('image/png', 'b', 'b.png'),
            ...part('application/pdf', 'doc', 'doc.pdf'),
            ...['--rel--', '']
        ];
        let parser = new MailParser();
        parser.on('data', data => data.type === 'attachment' && (data.content.resume(), data.release?.()));
        await new Promise(resolve => parser.on('end', resolve).end(message.join('\r\n')));

        let asked: unknown[] = [];
        let html = await new Promise((resolve, reject) =>
            parser.updateImageLinks(
                (attachment, callback) => {
                    asked.push(attachment.filename);
                    callback(null, `new:${attachment.filename}`);
                },
                (err, result) => (err ? reject(err) : resolve(result))
            )
        );
        t.assert.deepStrictEqual(asked, ['b.png', 'first-a.png']);
        t.assert.strictEqual(html, '<img src="new:b.png"><img src="new:first-a.png"><img src="new:b.png"><a href="cid:doc">x</a>');
    });

    it('a failing replacement is reported to the callback', (t: TestContext, done) => {
        let parser: any = new MailParser();
        parser.on('data', (data: any) => {
            if (data.type === 'attachment') {
                data.content.on('data', () => false);
                data.content.on('end', () => data.release());
            }
        });
        parser.on('end', () => {
            // a value that throws when converted to a string stands in for a RangeError
            let url = {
                toString() {
                    throw new RangeError('Invalid string length');
                }
            };
            parser.updateImageLinks(
                (attachment: unknown, done: (err: null, url: unknown) => void) => done(null, url),
                (err: unknown, html: unknown) => {
                    t.assert.ok(err instanceof RangeError);
                    t.assert.strictEqual(html, undefined);
                    done();
                }
            );
        });
        parser.end(Buffer.from(cidMessage(PNG, 1)));
    });
});

describe('Splitter errors after end of input', () => {
    it('too many MIME nodes rejects', (t: TestContext, done) => {
        let lines = ['Content-Type: multipart/mixed; boundary=b', 'Subject: parts', ''];
        for (let i = 0; i < 1100; i++) {
            lines.push('--b', 'Content-Type: text/plain', '', 'part' + i);
        }
        lines.push('--b--', '');
        simpleParser(lines.join('\r\n'))
            .then((mail: any) => {
                t.assert.ok(false, 'resolved with a truncated message ending in ' + JSON.stringify(mail.text.slice(-10)));
                done();
            })
            .catch(err => {
                t.assert.strictEqual(err.code, 'EMAXLEN');
                done();
            });
    });

    it('oversized header block rejects', (t: TestContext, done) => {
        let message = 'Subject: big\r\nX-Big: ' + 'a'.repeat(1100 * 1024) + '\r\n\r\nbody\r\n';
        simpleParser(Buffer.from(message))
            .then(() => {
                t.assert.ok(false, 'resolved');
                done();
            })
            .catch(err => {
                t.assert.strictEqual(err.code, 'EMAXLEN');
                done();
            });
    });
});

test('Encoded-word display name check is linear', (t: TestContext, done) => {
    // "<a" followed by a long run of @ once made a bracketed-address regex backtrack quadratically
    let run = (n: number) => {
        let name = '=?utf-8?B?' + Buffer.from('<a' + '@'.repeat(n)).toString('base64') + '?=';
        let addresses = [{ name, address: '' }];
        let parser: any = new MailParser();
        let start = process.hrtime.bigint();
        parser.decodeAddresses(addresses);
        let elapsed = Number(process.hrtime.bigint() - start) / 1e6;
        t.assert.strictEqual(addresses.length, 1);
        t.assert.strictEqual(addresses[0].name, '<a' + '@'.repeat(n));
        return elapsed;
    };

    run(1000); // warm up
    let small = run(100000);
    let large = run(200000);
    t.assert.ok(large < small * 3 + 50, `200k took ${large}ms, 100k took ${small}ms`);
    t.assert.ok(large < 1000, `200k took ${large}ms`);

    // a decoded bracketed address stays a display name, it is never parsed as an address
    let addresses = [{ name: '=?utf-8?B?' + Buffer.from('Name <user@example.com>').toString('base64') + '?=', address: '' }];
    new MailParser().decodeAddresses(addresses);
    t.assert.strictEqual(addresses[0].address, '');
    t.assert.strictEqual(addresses[0].name, 'Name <user@example.com>');
    done();
});

test('HTML too long to convert yields empty text and keeps the HTML', (t: TestContext, done) => {
    let calls: any[] = [];
    let html = '<p>' + 'x'.repeat(200) + '</p>\n';
    simpleParser('Content-Type: text/html\r\n\r\n' + html, { maxHtmlLengthToParse: 10 }, (err, mail: any) => {
        calls.push([err, mail]);
    });
    setTimeout(() => {
        // used to be reported as an 'error' event, which rejected the whole message
        t.assert.strictEqual(calls.length, 1);
        t.assert.ifError(calls[0][0]);
        let mail = calls[0][1];
        t.assert.strictEqual(mail.text, '');
        t.assert.strictEqual(mail.html, html);
        t.assert.ok(mail.textConversionError instanceof Error);
        t.assert.ok(/HTML too long/.test(mail.textConversionError.message));
        done();
    }, 300);
});

test('Deeply nested HTML is not converted to text but the message still parses', (t: TestContext, done) => {
    // 200k nested <b> made html-to-text throw after several seconds, and the 'error'
    // event rejected the message without its text, headers or attachments
    let html = '<b>'.repeat(200000) + 'deep' + '</b>'.repeat(200000);
    let message = [
        'Subject: nested',
        'Content-Type: multipart/mixed; boundary=m',
        '',
        '--m',
        'Content-Type: text/plain',
        '',
        'plain part',
        '--m',
        'Content-Type: text/html',
        '',
        html,
        '--m',
        'Content-Type: application/pdf; name=a.pdf',
        'Content-Disposition: attachment; filename=a.pdf',
        'Content-Transfer-Encoding: base64',
        '',
        'JVBERi0=',
        '--m--',
        ''
    ].join('\r\n');
    let start = Date.now();
    simpleParser(message, (err, mail: any) => {
        t.assert.ifError(err);
        let elapsed = Date.now() - start;
        t.assert.ok(elapsed < 2000, `took ${elapsed}ms`);
        t.assert.strictEqual(mail.subject, 'nested');
        t.assert.strictEqual(mail.text, 'plain part\n');
        t.assert.ok(mail.html.includes(html));
        t.assert.strictEqual(mail.attachments.length, 1);
        t.assert.strictEqual(mail.attachments[0].filename, 'a.pdf');
        t.assert.ok(mail.textConversionError instanceof Error);
        t.assert.ok(/nested deeper/.test(mail.textConversionError.message));

        // a root HTML message gets an empty text instead
        simpleParser('Content-Type: text/html\r\n\r\n' + html, (err, mail: any) => {
            t.assert.ifError(err);
            t.assert.strictEqual(mail.text, '');
            t.assert.strictEqual(mail.html, html);
            t.assert.ok(mail.textConversionError instanceof Error);

            // sloppy markup with thousands of unclosed cells is not deep, so it still converts
            let cells = '<table><tr>' + '<td>cell'.repeat(3000) + '</table>';
            simpleParser('Content-Type: text/html\r\n\r\n' + cells, (err, mail: any) => {
                t.assert.ifError(err);
                t.assert.ok(!mail.textConversionError);
                t.assert.ok(mail.text.includes('cell'));
                done();
            });
        });
    });
});

test('Markup that nests without looking nested is not converted to text', async (t: TestContext) => {
    // The depth check used to count tags by rules of its own, and each of these shapes nests
    // in htmlparser2 while those rules counted nothing: an <li> is only closed by a sibling
    // <li> that follows it directly, so alternating it with <p> opens two levels per pair,
    // and an end tag the parser does not match (its name is "b.x") closes nothing. 60k
    // <li><p> pairs, 410 KB, took 1.8 s to convert
    let shapes: { [name: string]: string } = {
        'li and p': '<li><p>'.repeat(60000) + 'deep',
        'dd and div': '<dd><div>'.repeat(60000) + 'deep',
        'td and span': '<table><tr>' + '<td><span>'.repeat(60000) + 'deep',
        'end tag of another name': '<b></b.x>'.repeat(60000) + 'deep',
        'end tag in a comment': '<b><!-- </b> -->'.repeat(60000) + 'deep'
    };
    for (let [name, html] of Object.entries(shapes)) {
        let start = Date.now();
        // eslint-disable-next-line no-await-in-loop
        let mail: any = await simpleParser('Subject: nested\r\nContent-Type: text/html\r\n\r\n' + html);
        let elapsed = Date.now() - start;
        t.assert.ok(elapsed < 1000, `${name} took ${elapsed}ms`);
        t.assert.ok(mail.textConversionError instanceof Error, name);
        t.assert.ok(/nested deeper/.test(mail.textConversionError.message), name);
        t.assert.strictEqual(mail.text, '', name);
        t.assert.strictEqual(mail.html, html, name);
        t.assert.strictEqual(mail.subject, 'nested', name);
    }
});

test('HTML is converted to text exactly when the parsed document is within the depth limit', async (t: TestContext) => {
    // Random tag soup, checked against the document htmlparser2 builds for it: the text
    // conversion has to be refused when that document is deeper than the limit and at no
    // other time. Whatever the parser does with a tag, the check must not see it differently
    // Lehmer generator, the run has to be the same every time
    let seed = 20261130;
    let random = () => {
        seed = (seed * 48271) % 2147483647;
        return seed / 2147483647;
    };
    let pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)] as T;

    let units = [
        '<b>',
        '<div>',
        '<span>',
        '<p>',
        '<li>',
        '<td>',
        '<tr>',
        '<dd>',
        '<dt>',
        '<option>',
        '<a href=">">',
        '<font color=red>',
        '<li><p>',
        '<dd><div>',
        '<td><span>',
        '<p><b>',
        '<table><tr><td>',
        '<ul><li>',
        '<select><optgroup><option>',
        '</b>',
        '</div>',
        '</span>',
        '</p>',
        '</li>',
        '</td>',
        '</table>',
        '</b.x>',
        '</ b>',
        '</>',
        '</1>',
        '<br>',
        '<img src=x>',
        '<hr/>',
        '<div/>',
        '<b.x>',
        '<B>',
        '</B>',
        '<1b>',
        '< b>',
        'text',
        ' ',
        '<!-- <b> -->',
        '<!--> <b>',
        '<!---> <b>',
        '<!doctype html>',
        '<![CDATA[<b>]]>',
        '<?xml <b> ?>',
        '<script><b></script>',
        '<style><b></style>',
        '<title><b></title>',
        '<textarea><b></textarea>',
        '<svg><path/>',
        '<svg><g>',
        '</svg>',
        '<math><mi>',
        '<b',
        '<b title="<b>">',
        "<b title='>'><i>"
    ];

    let domDepth = (html: string) => {
        let deepest = 0;
        let queue: [any, number][] = [[parseDocument(html), 0]];
        while (queue.length) {
            let [node, depth] = queue.pop()!;
            deepest = Math.max(deepest, depth);
            for (let child of node.children || []) {
                if (child.type === 'tag' || child.type === 'script' || child.type === 'style') {
                    queue.push([child, depth + 1]);
                }
            }
        }
        return deepest;
    };

    let refused = 0;
    let converted = 0;
    for (let i = 0; i < 150; i++) {
        let html = '';
        let runs = 1 + Math.floor(random() * 6);
        for (let run = 0; run < runs; run++) {
            // one or two units, repeated: enough of them to get near the limit and past it
            let unit = pick(units) + (random() < 0.5 ? pick(units) : '');
            html += unit.repeat(1 + Math.floor(random() * 700));
        }

        let depth = domDepth(html);
        // eslint-disable-next-line no-await-in-loop
        let mail: any = await simpleParser('Content-Type: text/html\r\n\r\n' + html);
        let isRefused = !!mail.textConversionError && /nested deeper/.test(mail.textConversionError.message);
        t.assert.strictEqual(isRefused, depth > 1000, `depth ${depth}, refused ${isRefused}: ${html.slice(0, 200)}`);
        if (isRefused) {
            refused++;
        } else {
            converted++;
            t.assert.ok(!mail.textConversionError, `depth ${depth}: ${mail.textConversionError && mail.textConversionError.message}`);
        }
    }
    // the generator has to land on both sides of the limit for the comparison to mean anything
    t.assert.ok(refused >= 20, `${refused} refused`);
    t.assert.ok(converted >= 20, `${converted} converted`);
});

test('Repeated References headers are collected in linear time', (t: TestContext, done) => {
    // rebuilding the list with concat for every header took 1.8 s for 65k References lines
    let run = (n: number) => {
        let lines = [];
        for (let i = 0; i < n; i++) {
            lines.push({ key: 'references', line: `References: <${i}@example.com>` });
        }
        let parser: any = new MailParser();
        let best = Infinity;
        for (let i = 0; i < 3; i++) {
            let start = process.hrtime.bigint();
            let headers: any = parser.processHeaders(lines);
            best = Math.min(best, Number(process.hrtime.bigint() - start) / 1e6);
            t.assert.strictEqual(headers.get('references').length, n);
        }
        return best;
    };

    run(1000); // warm up
    let small = run(12500);
    let large = run(50000);
    // quadrupling the input costs a linear implementation about 4x and a quadratic one about 16x
    t.assert.ok(large < small * 6 + 50, `50k took ${large}ms, 12.5k took ${small}ms`);
    t.assert.ok(large < 1000, `50k took ${large}ms`);
    done();
});

test('Attachment streams honour backpressure', (t: TestContext, done) => {
    let content = Buffer.alloc(2 * 1024 * 1024);
    for (let i = 0; i < content.length; i++) {
        content[i] = (i * 31) % 256;
    }
    let message = Buffer.from(
        [
            'Content-Type: multipart/mixed; boundary=b',
            '',
            '--b',
            'Content-Type: application/octet-stream',
            'Content-Transfer-Encoding: base64',
            '',
            content.toString('base64').replace(/.{76}/g, '$&\r\n'),
            '--b--',
            ''
        ].join('\r\n')
    );
    // streamed in pieces, a single write hands the whole body over as one chunk
    let pieces = [];
    for (let i = 0; i < message.length; i += 16 * 1024) {
        pieces.push(message.subarray(i, i + 16 * 1024));
    }

    let parser: any = new MailParser();
    let buffered = -1;
    let received: Buffer | undefined;
    parser.on('data', (data: any) => {
        if (data.type !== 'attachment') {
            return;
        }
        // do not read for a while, the parser must stop feeding the stream
        setTimeout(() => {
            buffered = data.content.writableLength;
            let chunks: Buffer[] = [];
            data.content.on('data', (chunk: Buffer) => chunks.push(chunk));
            data.content.on('end', () => {
                received = Buffer.concat(chunks);
                data.release();
            });
        }, 500);
    });
    parser.on('end', () => {
        // was the whole 2 MB attachment before
        t.assert.ok(buffered >= 0 && buffered < 512 * 1024, 'buffered ' + buffered + ' bytes while paused');
        t.assert.ok(received && received.equals(content), 'content is byte-identical');
        done();
    });
    Readable.from(pieces).pipe(parser);
});

test('Attachment released without reading does not stall', (t: TestContext, done) => {
    let message = Buffer.from(
        [
            'Content-Type: multipart/mixed; boundary=b',
            '',
            '--b',
            'Content-Type: application/octet-stream',
            'Content-Transfer-Encoding: base64',
            '',
            Buffer.alloc(1024 * 1024, 1)
                .toString('base64')
                .replace(/.{76}/g, '$&\r\n'),
            '--b',
            'Content-Type: text/plain',
            '',
            'after',
            '--b--',
            ''
        ].join('\r\n')
    );
    let pieces = [];
    for (let i = 0; i < message.length; i += 16 * 1024) {
        pieces.push(message.subarray(i, i + 16 * 1024));
    }

    let parser: any = new MailParser();
    let text: string | undefined;
    parser.on('data', (data: any) => {
        if (data.type === 'attachment') {
            // released once the stream is already backed up, the content is never read
            setTimeout(() => data.release(), 200);
        } else if (data.type === 'text') {
            text = data.text;
        }
    });
    parser.on('end', () => {
        t.assert.strictEqual(text, 'after');
        done();
    });
    Readable.from(pieces).pipe(parser);
});

test('List-__proto__ header does not replace the prototype', (t: TestContext, done) => {
    simpleParser(
        'List-__proto__: <mailto:a@example.com>\r\nList-Constructor: <mailto:b@example.com>\r\nList-Help: <mailto:help@example.com>\r\n\r\nx\r\n',
        (err, mail: any) => {
            t.assert.ifError(err);
            let list = mail.headers.get('list');
            t.assert.strictEqual(Object.getPrototypeOf(list), Object.prototype);
            t.assert.deepStrictEqual(Object.keys(list), ['help']);
            t.assert.strictEqual(list.help.mail, 'help@example.com');
            done();
        }
    );
});

test('partId follows the MIME tree for sibling multiparts', (t: TestContext, done) => {
    let attachment = (name: string) => ['Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename="' + name + '"', '', name];
    let message = ([] as string[])
        .concat(
            ['Content-Type: multipart/mixed; boundary=m', '', '--m', 'Content-Type: multipart/related; boundary=r1', '', '--r1'],
            attachment('a'),
            ['--r1'],
            attachment('b'),
            ['--r1--', '', '--m', 'Content-Type: multipart/related; boundary=r2', '', '--r2'],
            attachment('c'),
            ['--r2--', '', '--m'],
            attachment('d'),
            ['--m--', '']
        )
        .join('\r\n');
    simpleParser(message, (err, mail: any) => {
        t.assert.ifError(err);
        t.assert.deepStrictEqual(
            mail.attachments.map((a: any) => a.filename + '=' + a.partId),
            ['a=1.1', 'b=1.2', 'c=2.1', 'd=3']
        );
        done();
    });
});

test('EUC-JP bodies decode through iconv-lite', (t: TestContext, done) => {
    // "nihongo" in EUC-JP
    let body = Buffer.from([0xc6, 0xfc, 0xcb, 0xdc, 0xb8, 0xec]);
    let message = Buffer.concat([Buffer.from('Content-Type: text/plain; charset=EUC-JP\r\nContent-Transfer-Encoding: 8bit\r\n\r\n'), body]);
    simpleParser(message, (err, mail: any) => {
        t.assert.ifError(err);
        t.assert.strictEqual(mail.text, Buffer.from('e697a5e69cace8aa9e', 'hex').toString());
        simpleParser(Buffer.concat([Buffer.from('Content-Type: text/plain; charset=eucjp\r\n\r\n'), body]), (err, mail: any) => {
            t.assert.ifError(err);
            t.assert.strictEqual(mail.text, Buffer.from('e697a5e69cace8aa9e', 'hex').toString());
            done();
        });
    });
});

test('the comments of a Content-Type are not part of its parameters', (t: TestContext, done) => {
    // `boundary=b (comment)` names the boundary b to Python and postal-mime, and now to the
    // headers map here as well, in step with the structure mailsplit splits
    simpleParser('Content-Type: multipart/mixed; boundary=b (comment)\r\nSubject: s\r\n\r\n--b\r\n\r\nx\r\n--b--\r\n', (err, mail: any) => {
        t.assert.ifError(err);
        t.assert.deepStrictEqual(mail.headers.get('content-type'), { value: 'multipart/mixed', params: { boundary: 'b' } });
        done();
    });
});

test('a boundary followed by a comment or opening with a parenthesis delimits the parts', async (t: TestContext) => {
    // `boundary=b (comment)` is the boundary b to Python and postal-mime, and `boundary=(c)b`
    // the boundary (c)b, so the parts they find under the delimiter lines a sender writes for
    // them are found here as well, instead of staying hidden in the data of the root part
    let message = (boundary: string, line: string) =>
        `Content-Type: multipart/mixed; boundary=${boundary}\r\n\r\n` +
        `--${line}\r\nContent-Type: text/html\r\n\r\n<p>html</p>\r\n` +
        `--${line}\r\nContent-Type: application/octet-stream; name=x.exe\r\n\r\nMZ\r\n` +
        `--${line}--\r\n`;
    let cases = [
        ['b (comment)', 'b'],
        ['(c)b', '(c)b']
    ];
    let mails: any[] = await Promise.all(cases.map(([boundary, line]) => simpleParser(message(boundary, line))));
    mails.forEach((mail, i) => {
        t.assert.strictEqual(mail.html, '<p>html</p>', cases[i][0]);
        t.assert.deepStrictEqual(
            mail.attachments.map((a: any) => a.filename),
            ['x.exe'],
            cases[i][0]
        );
    });
});

test('an RFC 2231 parameter is decoded once however the comments around its name are written', async (t: TestContext) => {
    // libmime decodes the continuation while parsing, so the name must not go through
    // decodeWords again: decoded once, a%3D%3Futf-8%3FQ%3F%3D2Eexe%3F%3D is the name
    // a=?utf-8?Q?=2Eexe?= that Python and postal-mime show, decoded twice it is a.exe. A
    // second scan of the raw header for the name read `(c)filename*=` as `(c)filename` once
    // the comment was dropped from the real parameter, and decoded it again, in the headers
    // map here and in the attachment mailsplit named
    let encoded = "utf-8''a%3D%3Futf-8%3FQ%3F%3D2Eexe%3F%3D";
    let once = 'a=?utf-8?Q?=2Eexe?=';
    let message = (disposition: string) =>
        'Content-Type: multipart/mixed; boundary=b\r\n\r\n' +
        `--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: ${disposition}\r\n\r\nMZ\r\n--b--\r\n`;
    let cases = [`attachment; filename*=${encoded}`, `attachment; (c)filename*=${encoded}`, `attachment; filename*(c)=${encoded}`];
    let mails: any[] = await Promise.all(cases.map(disposition => simpleParser(message(disposition))));
    mails.forEach((mail, i) => {
        t.assert.strictEqual(mail.attachments[0].filename, once, cases[i]);
        t.assert.strictEqual(mail.attachments[0].headers.get('content-disposition').params.filename, once, cases[i]);
    });
});

test('an attachment without the empty line after its headers is found', async (t: TestContext) => {
    // mailsplit read the content as more header lines, so the attachment was missing or
    // empty here while Python and postal-mime showed the file. The headers end at the
    // first line that can not be a header field
    let head = 'Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nSee attached.\r\n';
    let part =
        '--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=x.bin\r\n' +
        'Content-Transfer-Encoding: base64\r\ndGVzdCBhdHRhY2htZW50IGNvbnRlbnQK\r\n';
    let cases = {
        'next part follows': head + part + '--b\r\nContent-Type: text/plain\r\n\r\nbye\r\n--b--\r\n',
        'closing delimiter follows': head + part + '--b--\r\n',
        'input ends': head + part,
        'empty line after the content': head + part + '\r\n--b--\r\n',
        'top level headers without the empty line': 'Content-Type: multipart/mixed; boundary=b\r\n' + part.replace('base64\r\n', 'base64\r\n\r\n') + '--b--\r\n'
    };
    let names = Object.keys(cases);
    let mails: any[] = await Promise.all(Object.values(cases).map(message => simpleParser(message)));
    mails.forEach((mail, i) => {
        t.assert.deepStrictEqual(
            mail.attachments.map((attachment: any) => [attachment.filename, attachment.content.toString()]),
            [['x.bin', 'test attachment content\n']],
            names[i]
        );
    });
});

describe('address headers', () => {
    it('a long address of combining marks does not block the process', async (t: TestContext) => {
        // normalize() sorts such a run in quadratic time, 600 KB of it took about 30 seconds
        let start = Date.now();
        let mail = await simpleParser('From: <a@' + '\u0301\u0316'.repeat(150 * 1024) + '.test>\r\n\r\nx');
        t.assert.strictEqual(mail.text?.trim(), 'x');
        t.assert.ok(Date.now() - start < 5000, 'parsed in linear time');
    });

    it('a name that repeats the address in single quotes keeps the address', async (t: TestContext) => {
        let mail = await simpleParser("From: 'user@example.com' <user@example.com>\r\n\r\nx");
        t.assert.strictEqual(mail.from?.value[0].address, 'user@example.com');
    });
});

test('A domain that is too long to be one is not decoded from punycode', async (t: TestContext) => {
    // decoding takes time that grows with the square of the length, some ten seconds for this one
    let domain = `xn--${'a'.repeat(300 * 1024)}-${'a'.repeat(300 * 1024)}`;
    let started = Date.now();
    let mail = await simpleParser(`From: a@${domain}\r\nTo: b@xn--bcher-kva.example\r\n\r\nbody`);
    let elapsed = Date.now() - started;

    t.assert.ok(mail.from!.value[0].address === `a@${domain}`);
    t.assert.strictEqual([mail.to!].flat()[0].value[0].address, 'b@bücher.example');
    t.assert.ok(elapsed < 5000, `took ${elapsed}ms`);
});
