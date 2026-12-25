// Bundles html-to-text and htmlparser2, with everything they load, into dist/vendor/html.cjs, from
// src/html.cjs. Both have a CommonJS build of their own, but they ask for domutils 3, the last CommonJS
// line, and its denial of service problems are fixed only in 4.1, an ES module. The override in
// package.json puts domutils 4 under both, and the bundle makes that loadable without require(esm).
//
// They are devDependencies for that reason: nothing at runtime resolves the packages themselves.
//
// The licenses of the bundled packages are written to dist/vendor/html.LICENSES.txt and the package
// list to dist/vendor/html.packages.json, which EmailEngine's license listing and
// scripts/check-vendor-advisories.cjs read. The layout is the one of ../email-text-tools.

import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const SEPARATOR = '\n\n' + '-'.repeat(72) + '\n\n';

// The package directory a bundled input belongs to, scoped names included
function packageDirOf(input) {
    const parts = input.split('/');
    const index = parts.lastIndexOf('node_modules');
    if (index === -1) {
        return null;
    }
    const nameParts = parts[index + 1].startsWith('@') ? 2 : 1;
    return parts.slice(0, index + 1 + nameParts).join('/');
}

function readLicenseText(dir) {
    const file = fs.readdirSync(dir).find(name => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(name));
    return file ? fs.readFileSync(path.join(dir, file), 'utf8').trim() : null;
}

function describePackage(dir) {
    const { name, version, license } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (!license) {
        throw new Error(`No license declared by ${name}, which is bundled into dist/vendor`);
    }
    return { name, version, license, licenseText: readLicenseText(dir) };
}

function writePackageLists(root, outDir, metafile) {
    const dirs = new Set(Object.keys(metafile.inputs).map(packageDirOf).filter(Boolean));
    const list = [...dirs].map(dir => describePackage(path.join(root, dir))).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

    const packages = list.map(({ name, version, license }) => ({ name, version, license }));
    fs.writeFileSync(path.join(outDir, 'html.packages.json'), JSON.stringify(packages, null, 4) + '\n');

    const licenses = list.map(entry => `${entry.name}@${entry.version} (${entry.license})\n\n${entry.licenseText || `Licensed under ${entry.license}.`}`);
    fs.writeFileSync(path.join(outDir, 'html.LICENSES.txt'), ['dist/vendor/html.cjs bundles the following packages.', ...licenses].join(SEPARATOR) + '\n');
}

export function bundleVendor(root) {
    const outDir = path.join(root, 'dist', 'vendor');
    fs.mkdirSync(outDir, { recursive: true });
    const { metafile } = esbuild.buildSync({
        entryPoints: [path.join(root, 'src', 'html.cjs')],
        absWorkingDir: root,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'node20',
        outfile: path.join(outDir, 'html.cjs'),
        // Whitespace and syntax only, so stack traces keep the names. Licenses are written beside the bundle
        minifyWhitespace: true,
        minifySyntax: true,
        legalComments: 'none',
        metafile: true,
        logLevel: 'warning'
    });
    writePackageLists(root, outDir, metafile);
}
