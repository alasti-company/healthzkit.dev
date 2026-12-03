import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "vite-plus/test";

const source = readFileSync(new URL("../apps/docs/analytics.js", import.meta.url), "utf8");

function createBrowser(hostname = "healthzkit.dev", pathname = "/") {
  const views = [];
  const scripts = [];
  const window = Object.assign(new EventTarget(), {
    location: { hostname, pathname },
  });
  const document = {
    createElement(tag) {
      assert.equal(tag, "script");
      return Object.assign(new EventTarget(), { dataset: {} });
    },
    head: {
      appendChild(script) {
        scripts.push(script);
      },
    },
  };
  runInNewContext(source, { window, document });

  return {
    window,
    scripts,
    views,
    navigate(path) {
      window.location.pathname = path;
      window.dispatchEvent(new Event("mintlify:navigate"));
    },
    load() {
      window.stonks = { view: (path) => views.push(path) };
      scripts[0].dispatchEvent(new Event("load"));
    },
  };
}

test("loads the tracker with automatic collection disabled and records the initial path", () => {
  const browser = createBrowser("healthzkit.dev", "/guide/getting-started");
  assert.equal(browser.scripts.length, 1);
  assert.equal(browser.scripts[0].src, "https://assets.onedollarstats.com/stonks.js");
  assert.equal(browser.scripts[0].async, true);
  assert.equal(browser.scripts[0].dataset.autocollect, "false");
  assert.deepEqual(browser.views, []);

  browser.load();
  assert.deepEqual(browser.views, ["/guide/getting-started"]);
});

test("preserves the initial and intervening paths while the tracker loads", () => {
  const browser = createBrowser();
  browser.navigate("/");
  browser.navigate("/guide/getting-started");
  browser.navigate("/guide/getting-started");
  browser.navigate("/guide/scheduling");
  browser.navigate("/");
  assert.deepEqual(browser.views, []);

  browser.load();
  assert.deepEqual(browser.views, ["/", "/guide/getting-started", "/guide/scheduling", "/"]);
  browser.navigate("/");
  assert.equal(browser.views.length, 4);
});

test("tracks client-side transitions once and includes return visits after loading", () => {
  const browser = createBrowser();
  browser.load();
  browser.navigate("/");
  browser.navigate("/guide/scheduling");
  browser.navigate("/guide/scheduling");
  browser.navigate("/");
  assert.deepEqual(browser.views, ["/", "/guide/scheduling", "/"]);
});

test("removes the navigation listener and discards queued views if the tracker fails to load", () => {
  const browser = createBrowser();
  browser.navigate("/guide/scheduling");
  assert.equal(getEventListeners(browser.window, "mintlify:navigate").length, 1);

  browser.scripts[0].dispatchEvent(new Event("error"));
  assert.equal(getEventListeners(browser.window, "mintlify:navigate").length, 0);
  browser.navigate("/guide/getting-started");
  browser.load();
  assert.deepEqual(browser.views, []);
});

test("does not load analytics or register navigation listeners outside production", () => {
  for (const hostname of ["localhost", "preview.healthzkit.dev", "healthzkit.mintlify.app"]) {
    const browser = createBrowser(hostname);
    browser.navigate("/guide/scheduling");
    assert.deepEqual(browser.scripts, []);
    assert.deepEqual(browser.views, []);
    assert.equal(getEventListeners(browser.window, "mintlify:navigate").length, 0);
  }
});
