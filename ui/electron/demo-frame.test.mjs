import assert from "node:assert/strict";
import test from "node:test";
import { DEMO_CSP, DEMO_MAX_BYTES, demoResponse, guardDemoFrames } from "./demo-frame.mjs";

const url = (html, host = "0123456789abcdef") => `cleo-demo://${host}/?d=${Buffer.from(html).toString("base64url")}`;

test("a demo is served whole under its own policy, with the load reporter after it", async () => {
  const response = demoResponse({ url: url("<p>演示</p>") });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-security-policy"), DEMO_CSP);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  const body = await response.text();
  assert.ok(body.startsWith("<p>演示</p>\n<script>"));
  assert.match(body, /cleo-demo:ready/);
  // No network, no files, no frames, no forms; only its own inline code and data: images.
  assert.equal(DEMO_CSP, "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; "
    + "form-action 'none'; base-uri 'none'; sandbox allow-scripts");
});

test("empty, oversized, malformed and foreign requests get no document", () => {
  for (const request of [
    url(""), url("x".repeat(DEMO_MAX_BYTES + 1)), "cleo-demo://0123456789abcdef/?d=not+base64",
    url("<p>x</p>", "frame"), url("<p>x</p>").replace("/?d=", "/other?d="), "cleo-demo://0123456789abcdef/",
  ]) {
    const response = demoResponse({ url: request });
    assert.equal(response.status, 404, request.slice(0, 60));
    assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  }
  assert.equal(demoResponse({ url: url("x".repeat(DEMO_MAX_BYTES)) }).status, 200, "The limit itself is allowed");
});

test("a demo frame cannot navigate away from its own scheme", () => {
  let handler;
  guardDemoFrames({ on: (name, listener) => { assert.equal(name, "will-frame-navigate"); handler = listener; } });
  const navigate = (from, to, isMainFrame = false) => {
    let prevented = false;
    handler({ isMainFrame, frame: { url: from }, url: to, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  const demo = url("<p>x</p>");
  for (const target of ["cleo-file://root/a.html", "file:///etc/hosts", "https://example.com/", "cleo-demo://frame/x", "about:blank"]) {
    assert.equal(navigate(demo, target), true, target);
  }
  assert.equal(navigate(demo, url("<p>y</p>", "fedcba9876543210")), false, "Another demo may replace it");
  assert.equal(navigate("", demo), false, "A new frame loads its demo");
  assert.equal(navigate("cleo-file://root/a.pdf", "cleo-file://root/b.pdf"), false, "Other frames are not affected");
  assert.equal(navigate(demo, "https://example.com/", true), false, "The main window has its own guard");
});
