import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageContent } from "./MessageContent";

test("thinking blocks render as escaped text", () => {
  const markup = renderToStaticMarkup(
    <MessageContent
      content={[{ type: "thinking", thinking: "Check <b>first</b>" }]}
    />
  );
  assert.match(markup, /Check &lt;b&gt;first&lt;\/b&gt;/);
  assert.doesNotMatch(markup, /Unknown content type/);
});

test("thinking blocks without readable text explain why", () => {
  const redacted = renderToStaticMarkup(
    <MessageContent content={{ type: "redacted_thinking", data: "opaque" }} />
  );
  assert.match(redacted, /Redacted by the provider/);
  assert.doesNotMatch(redacted, /Unknown content type|opaque/);

  const empty = renderToStaticMarkup(
    <MessageContent content={{ type: "thinking", thinking: "" }} />
  );
  assert.match(empty, /No thinking text was captured/);
});
