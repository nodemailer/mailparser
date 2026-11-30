'use strict';

module.exports = {
    upgrade: true,
    // mailparser ships inside @yao-pkg/pkg binaries (via EmailEngine and other
    // downstream projects), so every dependency must stay CommonJS-compatible.
    // Reject any package whose newer releases moved to pure ESM - pkg cannot
    // bundle ESM-only modules. Add the offending package name here when an
    // upgrade flips it to ESM.
    reject: [
        // he 2.0.0 is ESM-only (exports only src/he.mjs) and requires Node >=22. require('he')
        // throws ERR_REQUIRE_ESM on Node 20 before 20.19, which mailparser still supports, and
        // pkg cannot bundle it. 1.2.0 is the last CommonJS release.
        'he'
    ],
    target: name => {
        // @types/node stays on the 20.x line so the compiler rejects APIs that do
        // not exist on Node 20, the oldest version the test suite runs on
        if (name === '@types/node') {
            return 'minor';
        }
        // typescript-eslint declares a peer range that excludes TypeScript 7
        if (name === 'typescript') {
            return 'minor';
        }
        // iconv-lite 1.0 (in alpha since 2026-10) requires Node 22 and moves to ES modules, relying on
        // require(esm). It is only a devDependency now (the tests encode fixtures with it, libmime
        // decodes with its own copy), but the tests run on Node 20 and should encode with the
        // release line libmime decodes with, so stay on 0.x: 'minor' still takes new 0.x releases.
        if (name === 'iconv-lite') {
            return 'minor';
        }
        // htmlparser2 is the parser html-to-text builds its document with, and the nesting depth
        // check has to count with that same parser: html-to-text 10 depends on ^10.1.0, so a
        // newer major here would put a second copy in the tree that parses differently from the
        // one that does the conversion. 11.0.0 and later are also ESM-only (no `require` export),
        // which pkg cannot bundle. Follow html-to-text: lift this when it moves to a newer major
        // that still loads as CommonJS.
        if (name === 'htmlparser2') {
            return 'minor';
        }
        return 'latest';
    }
};
