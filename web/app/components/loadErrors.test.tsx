import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import SessionView from "./SessionView";

const props = {
  sessions: [],
  total: 0,
  selectedSessionId: null,
  detail: null,
  isLoadingList: false,
  isLoadingDetail: false,
  onSelectSession: () => undefined,
  onOpenRequest: () => undefined,
};

test("a failed session list is not presented as empty", () => {
  const failed = renderToStaticMarkup(
    <SessionView {...props} listError="The proxy returned HTTP 500." />
  );
  assert.match(failed, /Sessions could not be loaded/);
  assert.doesNotMatch(failed, /No sessions found|0 captured conversations/);

  assert.match(
    renderToStaticMarkup(<SessionView {...props} />),
    /No sessions found/
  );
});

test("a failed session detail offers a retry", () => {
  const markup = renderToStaticMarkup(
    <SessionView
      {...props}
      selectedSessionId="session-1"
      detailError="The proxy returned HTTP 500."
    />
  );
  assert.match(markup, /Could not load this session/);
  assert.match(markup, /Retry/);
});
