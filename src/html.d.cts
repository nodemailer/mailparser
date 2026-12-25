// Only what mailparser calls is declared, and none of it reaches the public declarations
declare const html: {
    htmlToText(html: string, options?: { limits?: { maxDepth?: number } }): string;
    HtmlParser: typeof import('htmlparser2').Parser;
};
export = html;
