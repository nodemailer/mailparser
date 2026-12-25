'use strict';

// The HTML converter and the parser it builds its document with, one copy of htmlparser2 for both.
//
// The sources and the tests load the installed packages through this file. The published package does
// not: scripts/bundle-vendor.js compiles this file, with everything it loads, into the CommonJS file
// dist/vendor/html.cjs. The denial of service fixes of domutils, which both packages use, exist only as
// an ES module, which a @yao-pkg/pkg binary can not load.
module.exports = {
    htmlToText: require('html-to-text').htmlToText,
    HtmlParser: require('htmlparser2').Parser
};
