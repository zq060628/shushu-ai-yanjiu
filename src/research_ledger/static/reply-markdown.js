"use strict";

const ReplyMarkdown = (() => {
  const parser = new marked.Marked({
    breaks: true,
    tokenizer: {
      // Chinese labels such as **结论：**可行 have no space after the closing delimiter.
      emStrong(src) {
        const pair = /^\*\*(?!\s)([^*\n\x60]+?)(?<![\s\\])\*\*(?!\*)/.exec(src);
        if (!pair || !/^\p{P}|\p{P}$/u.test(pair[1])) return false;
        return { type: "strong", raw: pair[0], text: pair[1], tokens: this.lexer.inlineTokens(pair[1]) };
      },
    },
  });

  // Only create known elements. Model HTML stays text and images never trigger requests.
  const tags = {
    paragraph: "p", strong: "strong", em: "em", del: "del", br: "br", hr: "hr",
    blockquote: "blockquote", list_item: "li", codespan: "code",
  };
  function append(parent, tokens, links = true) {
    for (const token of tokens) {
      const { type, text, tokens: children } = token;
      if (type === "space" || type === "def") continue;
      if (type === "list") {
        const list = el(token.ordered ? "ol" : "ul");
        if (token.ordered) list.start = token.start;
        append(list, token.items);
        parent.append(list);
      } else if (type === "table") {
        const scroll = el("div", undefined, "reply-table");
        const table = el("table");
        for (const cells of [token.header, ...token.rows]) {
          const row = el("tr");
          for (const cell of cells) {
            const td = el(cell.header ? "th" : "td");
            if (cell.align) td.setAttribute("align", cell.align);
            append(td, cell.tokens);
            row.append(td);
          }
          table.append(row);
        }
        scroll.append(table);
        parent.append(scroll);
      } else if (type === "code") {
        const pre = el("pre");
        pre.append(el("code", text));
        parent.append(pre);
      } else if (type === "checkbox") {
        parent.append(token.checked ? "☑ " : "☐ ");
      } else {
        let node;
        if (type === "link" && links) node = ConversationDesk.sourceLink(token.href);
        else if (type === "heading") node = el("h" + token.depth);
        else if (tags[type]) node = el(tags[type]);
        if (children) append(node || parent, children, links);
        else if (text) (node || parent).append(text);
        if (node) parent.append(node);
      }
    }
  }

  return {
    block(text, cls = "") {
      const node = el("div", undefined, cls ? "reply-markdown " + cls : "reply-markdown");
      append(node, parser.lexer(text));
      return node;
    },
    inline(tag, text = "", cls) {
      const node = el(tag, undefined, cls);
      // Structured fields also appear in buttons and summaries. Keep their labels non-interactive.
      append(node, new marked.Lexer(parser.defaults).inlineTokens(text), false);
      return node;
    },
  };
})();
