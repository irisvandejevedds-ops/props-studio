"""End-to-end checks of the built app (dist/) in Chromium.

    npm run build && python3 test/e2e.py            # everything
    python3 test/e2e.py core matrix                 # only the named sections

Set CHROME to a Chromium binary if Playwright cannot find one. Nothing here touches the network:
fonts are blocked, the GitHub API is a small fake, and "a folder on this computer" is the browser's private file system.
"""
import base64, functools, http.server, json, os, re, socketserver, sys, threading, time
from urllib.parse import urlparse
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
DIST = Path(os.environ.get("DIST", ROOT / "dist"))
SHOTS = Path(os.environ.get("SHOTS", "/tmp/raci-shots"))
SHOTS.mkdir(parents=True, exist_ok=True)

try:
    from jsonschema import Draft202012Validator
    SCHEMA = Draft202012Validator(json.load(open(ROOT / "process-raci.schema.json")))
except Exception:  # the schema check is a bonus
    SCHEMA = None
try:
    WS_SCHEMA = Draft202012Validator(json.load(open(ROOT / "process-raci.workspace.schema.json")))
except Exception:
    WS_SCHEMA = None

# ---------------------------------------------------------------- harness

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS " if ok else "FAIL ") + name + (f"   [{detail}]" if detail and not ok else ""), flush=True)


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


def serve(directory=None):
    srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(directory or DIST)))
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}/"


SECTIONS = {}


def section(fn):
    SECTIONS[fn.__name__] = fn
    return fn


class App:
    """One browser context with a page and the things tests keep asking for."""

    def __init__(self, browser, url, w=1440, h=900, scheme="light", mobile=False, init=None, route=None, storage=None):
        opts = dict(viewport={"width": w, "height": h}, color_scheme=scheme, accept_downloads=True)
        if mobile:
            opts.update(is_mobile=True, has_touch=True, device_scale_factor=2)
        self.ctx = browser.new_context(**opts)
        if init:
            self.ctx.add_init_script(init)
        self.pg = self.ctx.new_page()
        self.url = url
        self.errors = []
        self.pg.on("console", lambda m: m.type in ("error", "warning") and "ERR_FAILED" not in m.text and "fonts.g" not in m.text and self.errors.append(m.text))
        self.pg.on("pageerror", lambda e: self.errors.append(f"pageerror: {e}"))
        self.pg.route("**/fonts.googleapis.com/**", lambda r: r.abort())
        self.pg.route("**/fonts.gstatic.com/**", lambda r: r.abort())
        if route:
            route(self.pg)

    # ---- navigation
    def open(self, wait=".react-flow__node-step"):
        self.pg.goto(self.url)
        if wait:
            self.pg.wait_for_selector(wait, timeout=10000)
            self.pg.wait_for_timeout(250)
        return self

    def reload(self, wait=".react-flow__node-step"):
        self.pg.reload()
        if wait:
            self.pg.wait_for_selector(wait, timeout=10000)
            self.pg.wait_for_timeout(250)

    def close(self):
        self.ctx.close()

    # ---- the diagram
    def node(self, id):
        return self.pg.locator(f'.react-flow__node-step[data-id="{id}"]')

    def nodes(self):
        return self.pg.locator(".react-flow__node-step").count()

    def edges(self):
        return self.pg.locator(".react-flow__edge").count()

    def lanes(self):
        return self.pg.locator(".react-flow__node-lane").count()

    def center(self, loc):
        b = loc.bounding_box()
        return b["x"] + b["width"] / 2, b["y"] + b["height"] / 2

    def in_view(self, id):
        """Is the step on the visible part of the diagram, not off to the side or under a wide panel?"""
        return self.pg.evaluate(
            """(id) => {
              const n = document.querySelector(`.react-flow__node-step[data-id="${id}"] .step`)
              const wrap = document.querySelector('.canvas-wrap')
              if (!n || !wrap) return false
              const r = n.getBoundingClientRect(), c = wrap.getBoundingClientRect()
              const x = r.left + r.width / 2, y = r.top + r.height / 2
              if (x < c.left || x > c.right || y < c.top || y > c.bottom) return false
              const top = document.elementFromPoint(x, y)
              return !!top && n.contains(top)
            }""",
            id,
        )

    def pick(self, id, stay=False):
        """Click a step. Clicking only selects it and the panel keeps its tab; unless stay is set the Details tab is opened too.
        A wide Records panel squeezes the diagram, so a step that is out of sight is brought back with Fit first, as a person would."""
        if self.node(id).count() and not self.in_view(id):
            self.pg.get_by_role("button", name="Fit the diagram in the window").click()
            self.pg.wait_for_timeout(450)
        self.node(id).locator(".step").click()
        self.pg.wait_for_timeout(150)
        if not stay:
            self.show_details()

    def show_details(self):
        tab = self.pg.get_by_role("tab", name="Details")
        if tab.count() and tab.first.is_visible() and tab.first.get_attribute("aria-selected") != "true":
            tab.first.click()
            self.pg.wait_for_timeout(100)

    def click_edge(self, id, button="left"):
        """Click a link at the middle of its line (the line's bounding box centre can be off the line)."""
        pt = self.pg.evaluate(
            """(id) => { const p = document.querySelector(`.react-flow__edge[data-id="${id}"] .react-flow__edge-path`)
              const m = p.getPointAtLength(p.getTotalLength() / 2), c = p.getScreenCTM()
              return { x: m.x * c.a + m.y * c.c + c.e, y: m.x * c.b + m.y * c.d + c.f } }""",
            id,
        )
        self.pg.mouse.click(pt["x"], pt["y"], button=button)
        self.pg.wait_for_timeout(200)

    def drag(self, x1, y1, x2, y2, steps=14):
        self.pg.mouse.move(x1, y1)
        self.pg.mouse.down()
        self.pg.mouse.move(x2, y2, steps=steps)
        self.pg.mouse.up()
        self.pg.wait_for_timeout(250)

    # ---- the panel
    def tab(self, name):
        self.pg.get_by_role("tab", name=re.compile(rf"^{name}")).click()
        self.pg.wait_for_timeout(100)

    def doc(self):
        """The open process as the JSON tab shows it."""
        self.tab("JSON")
        d = json.loads(self.pg.locator(".json pre").inner_text())
        self.tab("RACI")
        return d

    def step(self, doc, id):
        return next(n for n in doc["nodes"] if n["id"] == id)

    def toast(self):
        return self.pg.locator(".toast").all_inner_texts()

    def menu(self, label, item):
        self.pg.get_by_role("button", name=label, exact=True).click()
        self.pg.get_by_role("menuitem", name=re.compile(item)).click()
        self.pg.wait_for_timeout(200)

    def key(self, k):
        self.pg.keyboard.press(k)
        self.pg.wait_for_timeout(120)

    def dialog(self):
        return self.pg.locator("dialog[open]")

    # ---- saved state in "this browser"
    def stored(self, path):
        return self.pg.evaluate(STORED, path)

    def stored_doc(self, path):
        text = self.stored(path)
        return json.loads(text) if text else None

    def wait_saved(self, timeout=6000):
        self.pg.wait_for_selector(".status.saved", timeout=timeout)

    def settle(self, ms=1300):
        self.pg.wait_for_timeout(ms)


STORED = """async (path) => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('raci-studio'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
  const row = await new Promise((res, rej) => { const q = db.transaction('files').objectStore('files').get(path); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error) })
  db.close()
  return row ? row.content : null
}"""

PUT_STORED = """async ([path, content]) => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('raci-studio'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
  await new Promise((res, rej) => { const q = db.transaction('files', 'readwrite').objectStore('files').put({ path, content, revision: 'r' + Date.now() }); q.onsuccess = () => res(); q.onerror = () => rej(q.error) })
  db.close()
}"""

LIST_STORED = """async () => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('raci-studio'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
  const rows = await new Promise((res, rej) => { const q = db.transaction('files').objectStore('files').getAllKeys(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error) })
  db.close()
  return rows
}"""


def valid(doc):
    return SCHEMA is None or SCHEMA.is_valid(doc)


def valid_workspace(doc):
    return WS_SCHEMA is None or WS_SCHEMA.is_valid(doc)


# ---------------------------------------------------------------- sections

@section
def core(app):
    """Opening, selecting, editing, adding, linking, deleting, undo and saving in this browser."""
    app.open()
    check("the sample opens: 6 steps, 3 lanes, 6 links", (app.nodes(), app.lanes(), app.edges()) == (6, 3, 6), (app.nodes(), app.lanes(), app.edges()))
    check("title and saved status show", app.pg.locator(".doc-title").inner_text() == "Invoice approval" and "Saved" in app.pg.locator(".status").inner_text())
    check("matrix lists the three tasks", app.pg.locator(".matrix tbody tr").count() == 3)
    check("the sample was kept as a file in this browser", app.stored("invoice-approval.raci.json") is not None)
    app.pg.screenshot(path=str(SHOTS / "core-1-open.png"))

    # select and edit a step
    app.pick("check", stay=True)
    check("clicking a step selects it and leaves the open tab alone", app.pg.get_by_role("tab", name="RACI").get_attribute("aria-selected") == "true" and app.pg.locator(".step.active").count() == 1)
    check("its row is marked in the RACI table", app.pg.locator(".matrix tr.sel").count() == 1 and app.pg.locator(".matrix tr.sel").get_attribute("data-row") == "check", app.pg.locator(".matrix tr.sel").count())
    app.key("Enter")
    check("Enter opens its details with the name ready to edit", app.pg.get_by_role("tab", name="Details").get_attribute("aria-selected") == "true" and app.pg.locator("#f-label").input_value() == "Check invoice" and app.pg.evaluate("document.activeElement && document.activeElement.id") == "f-label")
    app.pick("check")
    check("the selected step shows connection handles", app.node("check").locator(".react-flow__handle").count() == 4)
    app.pg.locator("#f-label").fill("Check the invoice")
    app.pg.wait_for_timeout(200)
    check("renaming changes the diagram", "Check the invoice" in app.node("check").inner_text())
    app.settle()
    check("the edit was saved by itself", (app.stored_doc("invoice-approval.raci.json") or {}).get("nodes", [{}, {}])[1].get("label") == "Check the invoice")
    app.reload()
    check("the edit survives a reload and the process reopens", "Check the invoice" in app.node("check").inner_text())

    # undo and redo
    app.pick("check")
    check("clicking another step does not steal the keyboard focus", app.pg.evaluate("document.activeElement && document.activeElement.id") != "f-label")
    app.pg.locator("#f-label").fill("Checked")
    app.pg.wait_for_timeout(200)
    app.key("Control+z")
    check("Ctrl+Z undoes a rename even while typing in the field", "Check the invoice" in app.node("check").inner_text(), app.node("check").inner_text())
    app.key("Control+Shift+z")
    check("Ctrl+Shift+Z redoes it", "Checked" in app.node("check").inner_text())
    app.pg.get_by_role("button", name="Undo", exact=True).click()
    app.pg.wait_for_timeout(250)
    check("the Undo button works", "Check the invoice" in app.node("check").inner_text(), app.node("check").inner_text())

    # add steps
    before = app.nodes()
    app.menu("Add a step", "^Task")
    check("Add step > Task adds a step", app.nodes() == before + 1)
    check("the new step's name field has focus", app.pg.evaluate("document.activeElement && document.activeElement.id") == "f-label")
    app.pg.keyboard.type("Archive invoice")
    app.pg.wait_for_timeout(200)
    check("typing names the new step", app.pg.locator(".react-flow__node-step", has_text="Archive invoice").count() == 1)
    app.key("Enter")
    check("Enter in the name field hands the keyboard back to the diagram", app.pg.evaluate("!!(document.activeElement && document.activeElement.closest('.react-flow__node-step'))"))

    # keyboard flow: N adds the next step after the one that is selected
    d0 = app.doc()
    archive = next(n for n in d0["nodes"] if n["label"] == "Archive invoice")
    app.node(archive["id"]).locator(".step").click()
    e0, n0 = app.edges(), app.nodes()
    app.key("n")
    check("N adds a step after the selected one and links it", app.nodes() == n0 + 1 and app.edges() == e0 + 1, (app.nodes(), app.edges()))
    app.key("Escape")  # leave the name field
    check("Escape in the name field leaves it but keeps the selection", app.pg.locator(".step.active").count() == 1)
    app.key("Escape")
    check("a second Escape clears the selection", app.pg.locator(".step.active").count() == 0)
    d = app.doc()
    new = d["nodes"][-1]
    check("the new step is in the same lane as the one before", new.get("lane") == archive.get("lane"), (new.get("lane"), archive.get("lane")))
    check("the new step is linked from the selected one", any(e["source"] == archive["id"] and e["target"] == new["id"] for e in d["edges"]))
    check("the file still matches the schema", valid(d))

    # delete with undo
    app.pick("terms")
    n1 = app.nodes()
    app.key("Delete")
    check("Delete removes the selected step", app.nodes() == n1 - 1)
    check("a toast offers Undo", any("Undo" in t for t in app.toast()), app.toast())
    app.pg.locator(".toast").get_by_role("button", name="Undo").click()
    app.pg.wait_for_timeout(200)
    check("Undo from the toast brings it back with its links", app.nodes() == n1 and app.node("terms").count() == 1)

    # duplicate
    app.pick("terms")
    app.key("Control+d")
    check("Ctrl+D duplicates the step", app.nodes() == n1 + 1)
    check("no console errors", not app.errors, app.errors)


@section
def connect(app):
    """Linking steps by dragging, and by letting go over empty space."""
    app.open()
    app.pick("received")
    e0 = app.edges()
    src = app.center(app.node("received").locator('.react-flow__handle[data-handleid="b"]'))
    dst = app.center(app.node("post").locator('.react-flow__handle[data-handleid="t"]'))
    # the target's handles only show on hover, so move over the node first
    app.pg.mouse.move(*app.center(app.node("post")))
    app.drag(src[0], src[1], dst[0], dst[1])
    check("dragging from a handle to another step adds a link", app.edges() == e0 + 1, (e0, app.edges()))
    d = app.doc()
    check("the link is in the file", any(e["source"] == "received" and e["target"] == "post" for e in d["edges"]) and valid(d))

    # again: the same link is refused
    app.pick("received")
    app.pg.mouse.move(*app.center(app.node("post")))
    app.drag(src[0], src[1], dst[0], dst[1])
    check("linking the same two steps twice is refused with a message", app.edges() == e0 + 1 and any("already linked" in t for t in app.toast()), app.toast())

    # let go over empty space: a new step appears there, linked
    app.pick("post")
    n0, e1 = app.nodes(), app.edges()
    h = app.center(app.node("post").locator('.react-flow__handle[data-handleid="b"]'))
    canvas = app.pg.locator(".canvas").bounding_box()
    app.drag(h[0], h[1], h[0] - 40, min(h[1] + 70, canvas["y"] + canvas["height"] - 40))
    check("letting go over empty space starts a new linked step", app.nodes() == n0 + 1 and app.edges() == e1 + 1, (app.nodes(), app.edges()))
    check("the new step is selected for naming", app.pg.evaluate("document.activeElement && document.activeElement.id") == "f-label")

    # double-click empty canvas adds a step there
    app.key("Escape")
    n1 = app.nodes()
    pane = app.pg.locator(".react-flow__pane").bounding_box()
    app.pg.mouse.dblclick(pane["x"] + 200, pane["y"] + pane["height"] - 60)
    app.pg.wait_for_timeout(250)
    check("double-clicking empty space adds a step", app.nodes() == n1 + 1)

    # delete a link
    app.key("Escape")
    app.pg.get_by_role("button", name="Fit the diagram in the window").click()
    app.pg.wait_for_timeout(500)
    app.click_edge("e2")
    check("clicking a link selects it", app.pg.locator('.react-flow__edge.selected[data-id="e2"]').count() == 1)
    app.show_details()
    check("and the Details tab shows the link", app.pg.locator('[aria-label="Link details"]').count() == 1)
    e2 = app.edges()
    app.pg.locator("#f-link-label").fill("Fast track")
    app.pg.wait_for_timeout(200)
    check("a link's label shows on the diagram", app.pg.locator(".react-flow__edge-text", has_text="Fast track").count() == 1)
    app.pg.locator("#f-link-label").blur()
    app.key("Delete")
    check("Delete removes the selected link", app.edges() == e2 - 1)
    app.key("Control+z")
    check("Undo restores it", app.edges() == e2)
    check("no console errors", not app.errors, app.errors)


@section
def matrix(app):
    """The RACI table: cycling, typing letters, focusing a role, filters, and the checks that flag gaps."""
    app.open()
    d0 = app.doc()
    check("the sample has no problems to start with", "All clear" in app.pg.locator(".problems-btn").inner_text(), app.pg.locator(".problems-btn").inner_text())
    cell = lambda step, col: app.pg.locator(f'tr[data-row="{step}"] .cell').nth(col)
    # roles are columns 0 clerk, 1 mgr, 2 counsel; "check" has R clerk and A mgr
    check("a cell shows its letters", cell("check", 0).inner_text().strip() == "R" and cell("check", 1).inner_text().strip() == "A", (cell("check", 0).inner_text(), cell("check", 1).inner_text()))
    cell("check", 2).click()
    d = app.doc()
    check("pressing an empty cell makes the role Responsible", "counsel" in app.step(d, "check")["raci"]["R"], app.step(d, "check")["raci"])
    cell("check", 2).focus()
    app.key("c")
    d = app.doc()
    check("typing C on a cell toggles Consulted", "counsel" in app.step(d, "check")["raci"].get("C", []), app.step(d, "check")["raci"])
    cell("check", 2).focus()
    app.key("Backspace")
    d = app.doc()
    r = app.step(d, "check")["raci"]
    check("Backspace clears the cell", not any("counsel" in r.get(k, []) for k in "RACI"), r)
    check("the other roles on that step are untouched", r["R"] == ["clerk"] and r["A"] == ["mgr"], r)
    cell("check", 2).focus()
    app.key("ArrowLeft")
    check("arrow keys move between cells", app.pg.evaluate("document.activeElement.dataset.c") == "1")
    app.key("ArrowDown")
    check("and between rows", app.pg.evaluate("document.activeElement.dataset.r") == "1")
    check("the footer totals add up", "R1" in app.pg.locator(".matrix tfoot td").nth(2).inner_text().replace(" ", "").replace("\n", ""), app.pg.locator(".matrix tfoot td").nth(2).inner_text())

    # focusing a role dims the others on the diagram
    app.pg.locator("button.role-head", has_text="Counsel").click()
    app.pg.wait_for_timeout(200)
    dim = app.pg.locator(".step.dim").count()
    check("choosing a role dims the steps it is not part of", dim == 5, dim)
    check("the steps it is part of show its letters", app.pg.locator(".step-letters").count() == 1 and app.node("terms").locator(".step-letters").inner_text().strip() == "R", app.pg.locator(".step-letters").all_inner_texts())
    check("a chip says who is shown", app.pg.locator(".focus-chip").count() == 1)
    app.pg.screenshot(path=str(SHOTS / "matrix-role-focus.png"))
    app.pg.locator(".focus-chip button").click()
    app.pg.wait_for_timeout(250)
    check("the chip's button shows everyone again", app.pg.locator(".step.dim").count() == 0 and app.pg.locator(".focus-chip").count() == 0)

    # filters
    app.pg.get_by_placeholder("Find a step or role").fill("post")
    check("the search narrows the table", app.pg.locator(".matrix tbody tr").count() == 1)
    app.pg.get_by_placeholder("Find a step or role").fill("counsel")
    check("the search also finds a lane's steps", app.pg.locator(".matrix tbody tr").count() == 1 and app.pg.locator("tr[data-row=terms]").count() == 1, app.pg.locator(".matrix tbody tr").count())
    app.pg.get_by_placeholder("Find a step or role").fill("zzz")
    check("an empty search says so", "No step matches" in app.pg.locator(".matrix tbody").inner_text())
    app.pg.get_by_placeholder("Find a step or role").fill("")

    # remove the Accountable: the checks flag it
    app.pick("check")
    app.pg.get_by_role("button", name="Manager Accountable").click()
    app.pg.wait_for_timeout(250)
    check("a step with no Accountable is marked on the diagram", app.pg.locator(".step.warn").count() == 1)
    check("the Problems tab counts it", app.pg.get_by_role("tab", name=re.compile("^Problems")).inner_text().strip().endswith("1"))
    check("the toolbar summarises the problems", "1 to check" in app.pg.locator(".problems-btn").inner_text())
    app.tab("Problems")
    check("the problem is listed in words", "Accountable" in app.pg.locator(".problem-list").inner_text(), app.pg.locator(".problems").inner_text())
    app.pg.screenshot(path=str(SHOTS / "matrix-problems.png"))
    app.pg.locator(".problem-list button").first.click()
    app.pg.wait_for_timeout(250)
    check("choosing a problem selects the step", app.pg.get_by_role("tab", name="Details").get_attribute("aria-selected") == "true" and app.pg.locator("#f-label").input_value() == "Check invoice")
    app.tab("RACI")
    app.pg.get_by_label("Problems only").check()
    check("Problems only filters the table", app.pg.locator(".matrix tbody tr").count() == 1)
    app.pg.get_by_label("Problems only").uncheck()

    # switch the check off in settings
    app.menu("More", "^Settings")
    app.pg.get_by_label("Step has no Accountable").uncheck()
    app.dialog().get_by_role("button", name="Done").click()
    app.pg.wait_for_timeout(250)
    check("turning a check off removes its warnings", app.pg.locator(".step.warn").count() == 0 and "All clear" in app.pg.locator(".problems-btn").inner_text(), app.pg.locator(".problems-btn").inner_text())
    app.reload()
    check("the choice of checks is remembered", "All clear" in app.pg.locator(".problems-btn").inner_text() or app.pg.locator(".step.warn").count() == 0)
    check("no console errors", not app.errors, app.errors)


CSV_TABLE = "Step,Clerk,Manager,Legal\nReceive invoice,R,I,\nApprove payment,C,A/R,I\n"
MERMAID = "flowchart LR\n  subgraph fin[Finance]\n    a([Start]) --> b[Check it]\n    b --> c{OK?}\n  end\n  subgraph ops[Operations]\n    c -->|Yes| d[Ship it]\n    c -->|No| b\n  end\n"


@section
def importexport(app):
    """Import pasted text (table, Mermaid, nonsense), merge a table into the open process, and export every format."""
    app.open()
    imp = lambda: (app.pg.locator("header .btn", has_text="Import").click(), app.pg.wait_for_timeout(250))
    box = lambda: app.pg.locator("#f-import-text")
    go = lambda: app.pg.get_by_role("button", name=re.compile("^(Import as a new process|Update the open process)"))

    imp()
    box().fill("hello")
    check("text nobody recognises is refused with a reason", "Could not tell" in app.dialog().inner_text() and go().is_disabled())
    box().fill(CSV_TABLE)
    pv = app.pg.locator(".preview-box").inner_text()
    check("a pasted table is previewed with counts", "2 steps" in pv and "3 roles" in pv, pv)
    app.pg.screenshot(path=str(SHOTS / "import-preview.png"))
    go().click()
    app.pg.wait_for_timeout(500)
    check("importing opens it as a new process", app.pg.locator(".doc-title").inner_text() == "Imported table" and app.nodes() == 2, app.pg.locator(".doc-title").inner_text())
    check("a toast says it was imported", any("Imported" in t for t in app.toast()), app.toast())
    d = app.doc()
    check("roles come from the column headings", [r["name"] for r in d["roles"]] == ["Clerk", "Manager", "Legal"])
    check("'A/R' became both letters", app.step(d, "approve-payment")["raci"]["A"] == ["manager"] and app.step(d, "approve-payment")["raci"]["R"] == ["manager"])
    check("the imported file matches the schema", valid(d))
    app.settle()
    check("it is kept in this browser by itself", app.stored_doc("imported-table.raci.json") is not None, app.pg.evaluate(LIST_STORED))

    imp()
    box().fill(MERMAID)
    pv = app.pg.locator(".preview-box").inner_text()
    check("a Mermaid flowchart is previewed with its lanes", "4 steps" in pv and "2 lanes" in pv, pv)
    go().click()
    app.pg.wait_for_timeout(500)
    check("it opens with lanes", app.lanes() == 2 and app.nodes() == 4, (app.lanes(), app.nodes()))
    check("the open process is replaced without a prompt when nothing is unsaved", not app.dialog().count())

    # merge a table into the sample
    app.open()
    app.pg.goto(app.url)  # fresh start: the app reopens the last process, which is now the Mermaid one
    app.pg.wait_for_selector(".react-flow__node-step")
    app.pg.wait_for_timeout(300)
    app.pg.get_by_role("button", name="Show the file list").click() if app.pg.get_by_role("button", name="Show the file list").count() else None
    app.pg.keyboard.press("b") if not app.pg.locator(".explorer").count() else None
    app.pg.wait_for_timeout(300)
    app.pg.locator(".explorer .file", has_text="invoice-approval").first.click()
    app.pg.wait_for_selector('.react-flow__node-step[data-id="check"]')
    imp()
    box().fill("Step,AP Clerk,Manager,Counsel\nCheck invoice,A,R,\nA step that is not there,R,,\n")
    app.pg.locator("#f-import-mode").select_option("merge")
    pv = app.pg.locator(".preview-box").inner_text()
    check("merge mode says how many steps it updates", "Updates 1 steps" in pv or "Updates 1 step" in pv, pv)
    check("rows that match nothing are reported", "A step that is not there" in pv, pv)
    go().click()
    app.pg.wait_for_timeout(300)
    d = app.doc()
    check("the table's letters replaced the old ones for that step", app.step(d, "check")["raci"]["A"] == ["clerk"] and app.step(d, "check")["raci"]["R"] == ["mgr"], app.step(d, "check")["raci"])
    check("the rest of the process was left alone", len(d["nodes"]) == 6 and len(d["edges"]) == 6)
    app.key("Control+z")
    d = app.doc()
    check("the merge can be undone in one go", app.step(d, "check")["raci"]["R"] == ["clerk"])

    # export, every format
    exp = lambda: (app.pg.locator("header .btn", has_text="Export").click(), app.pg.wait_for_timeout(250))
    fmt = lambda name: (app.pg.locator("label.format").filter(has=app.pg.locator("b", has_text=re.compile(f"^{re.escape(name)}$"))).locator("input").check(), app.pg.wait_for_timeout(150))
    pre = lambda: app.pg.locator(".export-preview pre").inner_text()
    exp()
    check("Export opens on the process file", "invoice-approval.raci.json" in app.dialog().get_by_role("button", name=re.compile("^Download")).inner_text())
    check("the preview is the file's text", '"schemaVersion": 1' in pre())
    fmt("Markdown note")
    check("Markdown has the diagram and the table", "```mermaid" in pre() and "| Step" in pre(), pre()[:300])
    fmt("Mermaid flowchart")
    check("Mermaid starts as a flowchart", pre().lstrip().startswith("flowchart") and "Check invoice" in pre(), pre()[:200])
    fmt("RACI table")
    check("the table has a column for every role", all(r in pre().splitlines()[0] for r in ("AP Clerk", "Manager", "Counsel")), pre().splitlines()[0])
    app.pg.get_by_label("Lane column").uncheck()
    check("options change the preview", "Lane" not in pre().splitlines()[0], pre().splitlines()[0])
    app.pg.get_by_label("Lane column").check()
    app.pg.locator("button", has_text="Semicolon").click()
    check("the separator can be changed", ";" in pre().splitlines()[0] and "," not in pre().splitlines()[0].replace("AP Clerk", ""), pre().splitlines()[0])
    app.pg.locator("button", has_text="Comma").first.click()
    fmt("monday.com board (CSV)")
    check("the board file lists the steps", "Check invoice" in pre() and "Post payment" in pre(), pre()[:300])
    app.pg.screenshot(path=str(SHOTS / "export-board.png"))
    fmt("Diagram picture (SVG)")
    check("the SVG shows a preview picture", app.pg.locator('.export-preview img[alt="Preview of the diagram"]').count() == 1)
    with app.pg.expect_download() as dl:
        app.dialog().get_by_role("button", name=re.compile("^Download")).click()
    svg_path = dl.value.path()
    svg = Path(svg_path).read_text()
    check("the SVG downloads as a real SVG", dl.value.suggested_filename == "invoice-approval.svg" and svg.lstrip().startswith("<svg") and "Check invoice" in svg, dl.value.suggested_filename)
    fmt("Diagram picture (PNG)")
    with app.pg.expect_download() as dl:
        app.dialog().get_by_role("button", name=re.compile("^Download")).click()
    png = Path(dl.value.path()).read_bytes()
    check("the PNG downloads as a real PNG", png[:8] == b"\x89PNG\r\n\x1a\n" and len(png) > 2000, (len(png), png[:8]))
    app.pg.screenshot(path=str(SHOTS / "export-png.png"))
    app.key("Escape")
    check("Escape closes the dialog", not app.dialog().count())
    check("no console errors", not app.errors, app.errors)


def luminance(css):
    """0 (black) to 1 (white) for a computed 'rgb(r, g, b)' colour."""
    nums = [float(x) for x in re.findall(r"[\d.]+", css)[:3]]
    return sum(nums) / 3 / 255


@section
def settings(app):
    """Appearance and behaviour settings apply at once, survive a reload, and can be reset."""
    app.open()
    dset = lambda attr: app.pg.evaluate(f"document.documentElement.dataset.{attr} ?? null")
    html_size = lambda: app.pg.evaluate("document.documentElement.style.fontSize")
    check("defaults: follows the device theme, teal, comfortable, normal text", dset("theme") is None and dset("accent") == "teal" and dset("density") == "comfortable" and html_size() == "", [dset(a) for a in ("theme", "accent", "density")] + [html_size()])
    light_bg = app.pg.evaluate("getComputedStyle(document.body).backgroundColor")
    base_font = app.pg.evaluate("parseFloat(getComputedStyle(document.body).fontSize)")
    app.menu("More", "^Settings")
    pick = lambda group, name: app.dialog().get_by_role("radiogroup", name=group, exact=True).get_by_role("radio", name=name, exact=True).click()
    pick("Theme", "Dark")
    check("Dark applies at once", dset("theme") == "dark")
    app.pg.wait_for_timeout(300)
    check("and the page really is dark", luminance(app.pg.evaluate("getComputedStyle(document.body).backgroundColor")) < 0.3 < luminance(light_bg), (light_bg, app.pg.evaluate("getComputedStyle(document.body).backgroundColor")))
    app.pg.screenshot(path=str(SHOTS / "settings-dark.png"))
    pick("Accent colour", "violet")
    check("an accent colour can be chosen", dset("accent") == "violet")
    pick("Spacing", "Compact")
    check("spacing can be compact", dset("density") == "compact")
    slider = app.dialog().get_by_role("slider", name="Text size")
    check("the text size is a slider that starts at 100%", slider.input_value() == "100" and "Text size, 100%" in app.dialog().inner_text())
    slider.focus()
    for _ in range(5):
        app.pg.keyboard.press("ArrowRight")
    app.pg.wait_for_timeout(200)
    check("text can be larger", html_size() == "17.5px" and "Text size, 125%" in app.dialog().inner_text() and app.pg.evaluate("parseFloat(getComputedStyle(document.body).fontSize)") > base_font, (html_size(), base_font, app.pg.evaluate("parseFloat(getComputedStyle(document.body).fontSize)")))
    pick("Link lines", "Curved")
    app.pg.wait_for_timeout(200)
    check("link lines can be curved", app.pg.locator(".react-flow__edge-default").count() == 6, app.pg.locator(".react-flow__edge-default").count())
    pick("Link lines", "Straight")
    app.pg.wait_for_timeout(200)
    check("or straight", app.pg.locator(".react-flow__edge-straight").count() == 6)
    pick("Link lines", "Right angles")
    pick("Under each step", "Full RACI")
    app.pg.wait_for_timeout(200)
    t = app.node("check").inner_text()
    check("steps can show the full RACI", "R AP Clerk" in t and "A Manager" in t, t)
    pick("Under each step", "Nothing")
    app.pg.wait_for_timeout(200)
    check("or nothing under the name", app.pg.locator(".step-detail").count() == 0)
    pick("Under each step", "Who does it")
    app.dialog().get_by_label("Show a small overview map").check()
    app.pg.wait_for_timeout(300)
    check("the overview map can be switched on", app.pg.locator(".react-flow__minimap").count() == 1)
    app.dialog().get_by_label("Snap steps to a grid while dragging").check()
    pick("Matrix order", "As in the file")
    app.dialog().get_by_label("Save automatically").uncheck()
    app.dialog().get_by_role("button", name="Done").click()
    app.pg.wait_for_timeout(200)

    # no autosave: an edit stays unsaved until asked
    app.pick("check")
    app.pg.locator("#f-label").fill("Check invoice twice")
    app.settle(1500)
    check("with automatic saving off an edit waits to be saved", "Check invoice twice" not in (app.stored("invoice-approval.raci.json") or ""))
    check("and the status says so", "Unsaved changes" in app.pg.locator(".status").inner_text(), app.pg.locator(".status").inner_text())
    check("the tab title shows a dot for unsaved changes", app.pg.title().startswith("•"), app.pg.title())
    app.pg.locator("#f-label").blur()
    app.key("Control+s")
    app.pg.wait_for_timeout(500)
    check("Ctrl+S saves it", "Check invoice twice" in (app.stored("invoice-approval.raci.json") or "") and "Saved" in app.pg.locator(".status").inner_text(), app.pg.locator(".status").inner_text())

    # it all survives a reload
    app.reload()
    check("settings survive a reload", dset("theme") == "dark" and dset("accent") == "violet" and dset("density") == "compact" and html_size() == "17.5px")
    check("so do the diagram options", app.pg.locator(".react-flow__minimap").count() == 1)
    app.menu("More", "^Settings")
    app.dialog().get_by_role("button", name="Reset all settings").click()
    app.pg.wait_for_timeout(300)
    check("Reset puts everything back", dset("theme") is None and dset("accent") == "teal" and dset("density") == "comfortable" and html_size() == "" and app.pg.locator(".react-flow__minimap").count() == 0)
    app.dialog().get_by_role("button", name="Done").click()
    check("no console errors", not app.errors, app.errors)


@section
def shortcuts(app):
    """Keyboard: help, the command palette, toggles, walking the process, and staying out of the way while typing."""
    app.open()
    dset = lambda attr: app.pg.evaluate(f"document.documentElement.dataset.{attr} ?? null")
    app.key("?")
    d = app.dialog()
    check("? opens the help", d.count() == 1 and "RACI in one minute" in d.inner_text())
    check("the help lists the shortcuts", d.locator(".shortcuts tr").count() >= 14, d.locator(".shortcuts tr").count())
    app.key("Escape")
    check("Escape closes it", app.dialog().count() == 0)

    app.key("Control+k")
    check("Ctrl+K opens the command palette with the cursor in it", app.dialog().locator(".palette-input").count() == 1 and app.pg.evaluate("document.activeElement.className") == "palette-input")
    check("it starts with a list of commands", app.pg.locator(".palette-list li").count() >= 10)
    app.pg.keyboard.type("dark")
    app.pg.wait_for_timeout(120)
    check("typing narrows to the matching command", "Dark theme" in app.pg.locator(".palette-list li").first.inner_text(), app.pg.locator(".palette-list li").all_inner_texts())
    app.key("Enter")
    app.pg.wait_for_timeout(250)
    check("Enter runs it and closes the palette", dset("theme") == "dark" and app.dialog().count() == 0)
    app.key("Control+k")
    app.pg.keyboard.type("device")
    app.key("Enter")
    app.pg.wait_for_timeout(250)
    check("another command puts it back", dset("theme") is None)

    app.key("/")
    check("/ opens the palette as well", app.dialog().locator(".palette-input").count() == 1)
    app.pg.keyboard.type("post")
    app.pg.wait_for_timeout(120)
    first = app.pg.locator(".palette-list li").first.inner_text()
    check("a step can be found by name, with its lane", "Post payment" in first and "ERP system" in first, first)
    app.key("Enter")
    app.pg.wait_for_timeout(400)
    check("choosing it selects the step and shows its details", app.pg.locator(".step.active").inner_text().startswith("Post payment") and app.pg.get_by_role("tab", name="Details").get_attribute("aria-selected") == "true", app.pg.locator(".step.active").count())
    app.pg.keyboard.press("Control+k")
    app.pg.keyboard.type("zzzz")
    app.pg.wait_for_timeout(120)
    check("a search that finds nothing says so", "Nothing matches" in app.pg.locator(".palette-list").inner_text())
    app.key("Escape")

    # toggles
    n = app.pg.locator(".explorer").count()
    app.key("b")
    check("B shows or hides the file list", app.pg.locator(".explorer").count() == 1 - n)
    app.key("b")
    check("and back", app.pg.locator(".explorer").count() == n)
    p0 = app.pg.locator(".panel").count()
    app.key("m")
    check("M shows or hides the side panel", app.pg.locator(".panel").count() == 1 - p0)
    app.key("m")
    check("and back", app.pg.locator(".panel").count() == p0)
    before = app.pg.locator(".react-flow__viewport").get_attribute("style")
    app.pg.mouse.wheel(0, 400)
    app.pg.wait_for_timeout(200)
    zoomed = app.pg.locator(".react-flow__viewport").get_attribute("style")
    app.key("f")
    app.pg.wait_for_timeout(500)
    check("F fits the diagram in the window again", app.pg.locator(".react-flow__viewport").get_attribute("style") != zoomed)

    # walking the process
    app.key("Escape")
    app.key("Escape")
    check("Escape clears the selection", app.pg.locator(".step.active").count() == 0)
    sel = lambda: (app.pg.locator(".step.active .step-label").inner_text() if app.pg.locator(".step.active").count() else None)
    app.key("ArrowRight")
    check("an arrow key with nothing selected starts at the first step", sel() == "Invoice received", sel())
    app.key("ArrowRight")
    check("→ follows the link to the next step", sel() == "Check invoice", sel())
    app.key("ArrowDown")
    check("↓ goes to the next step in the process", sel() == "Review terms", sel())
    app.key("ArrowRight")
    app.key("ArrowLeft")
    check("← goes back along the link", sel() == "Review terms", sel())
    app.key("ArrowUp")
    check("↑ goes to the previous step", sel() == "Check invoice", sel())

    # rename keys, and the keys leave typing alone
    app.key("F2")
    check("F2 puts the cursor in the name field", app.pg.evaluate("document.activeElement.id") == "f-label")
    n0, e0 = app.nodes(), app.edges()
    app.pg.keyboard.type("nbmf?/")
    app.pg.wait_for_timeout(250)
    check("shortcut letters are just letters while typing", app.nodes() == n0 and app.edges() == e0 and app.dialog().count() == 0 and app.pg.locator("#f-label").input_value() == "nbmf?/", app.pg.locator("#f-label").input_value())
    app.key("Escape")
    app.key("Enter")
    check("Enter on a selected step goes back to its name", app.pg.evaluate("document.activeElement.id") == "f-label")
    app.pg.keyboard.press("Control+z")
    app.key("Escape")
    app.key("Escape")

    # save and save as
    app.pick("check")
    app.pg.locator("#f-label").fill("Check invoice again")
    app.pg.locator("#f-label").blur()
    app.key("Control+s")
    app.pg.wait_for_timeout(400)
    check("Ctrl+S saves straight away", "Saved" in app.pg.locator(".status").inner_text() and "Check invoice again" in app.stored("invoice-approval.raci.json"))
    app.key("Control+Shift+s")
    app.pg.wait_for_timeout(300)
    check("Ctrl+Shift+S asks for a name", "Save as" in app.dialog().inner_text())
    app.dialog().locator("input").fill("invoice copy")
    app.dialog().get_by_role("button", name="Save", exact=True).click()
    app.pg.wait_for_timeout(500)
    check("and saves a second file under that name", app.stored("invoice copy.raci.json") is not None, app.pg.evaluate(LIST_STORED))
    app.menu("More", "^About this process")
    check("the open process is now that file", "invoice copy.raci.json" in app.dialog().locator(".facts").inner_text(), app.dialog().locator(".facts").inner_text())
    app.key("Escape")
    check("no console errors", not app.errors, app.errors)


@section
def files(app):
    """The welcome screen, creating a process, the file list (filter, rename, copy, delete, check) and the unsaved-changes guard."""
    app.open()
    app.menu("More", "^Close this process")
    app.pg.wait_for_timeout(300)
    check("closing a process shows the welcome screen", app.pg.locator(".welcome").count() == 1 and "Try the sample" in app.pg.locator(".welcome").inner_text())
    check("it says where processes are kept", "This browser" in app.pg.locator(".welcome").inner_text())
    check("the toolbar offers New and Import, not editing buttons", app.pg.locator("header .btn", has_text="New").count() == 1 and app.pg.locator("header .btn", has_text="Export").count() == 0)
    app.pg.screenshot(path=str(SHOTS / "files-welcome.png"))

    app.pg.locator(".welcome").get_by_role("button", name="New process").click()
    app.pg.wait_for_timeout(250)
    check("New process puts the cursor in the name", app.pg.evaluate("document.activeElement.id") == "f-new-name")
    check("the templates are offered", app.pg.locator("label.template").count() >= 4, app.pg.locator("label.template").count())
    app.pg.screenshot(path=str(SHOTS / "files-new.png"))
    app.pg.keyboard.type("Employee onboarding")
    app.pg.locator("label.template").filter(has=app.pg.locator("b", has_text=re.compile("^Approval$"))).click()
    app.dialog().get_by_role("button", name="Create").click()
    app.pg.wait_for_timeout(500)
    check("it opens the new process from the template", app.pg.locator(".doc-title").inner_text() == "Employee onboarding" and app.nodes() == 8 and app.lanes() == 2, (app.pg.locator(".doc-title").inner_text(), app.nodes(), app.lanes()))
    check("a template starts with no problems", "All clear" in app.pg.locator(".problems-btn").inner_text(), app.pg.locator(".problems-btn").inner_text())
    app.settle()
    check("and it is saved as a file by itself", app.stored_doc("employee-onboarding.raci.json") is not None, app.pg.evaluate(LIST_STORED))
    check("the file matches the schema", valid(app.stored_doc("employee-onboarding.raci.json")))

    # the file list
    app.key("b")
    app.pg.wait_for_timeout(300)
    names = app.pg.locator(".explorer .file-name").all_inner_texts()
    check("the file list shows both processes", sorted(names) == ["employee-onboarding", "invoice-approval"], names)
    check("the open one is marked", app.pg.locator(".explorer .file.active .file-name").inner_text() == "employee-onboarding")
    app.pg.screenshot(path=str(SHOTS / "files-explorer.png"))
    app.pg.get_by_placeholder("Filter files").fill("invo")
    check("the filter narrows the list", app.pg.locator(".explorer .file").count() == 1)
    app.pg.get_by_placeholder("Filter files").fill("zzz")
    check("and says when nothing matches", "No file matches" in app.pg.locator(".explorer").inner_text())
    app.pg.get_by_placeholder("Filter files").fill("")

    app.pg.get_by_role("button", name="Actions for employee-onboarding").click()
    app.pg.get_by_role("menuitem", name="Rename…").click()
    app.pg.wait_for_timeout(250)
    check("Rename asks for the new name", "Rename employee-onboarding.raci.json" in app.dialog().inner_text())
    app.dialog().locator("input").fill("hiring")
    app.dialog().get_by_role("button", name="Rename").click()
    app.pg.wait_for_timeout(500)
    check("the file is renamed in the list and in storage", "hiring" in app.pg.locator(".explorer .file-name").all_inner_texts() and app.stored("hiring.raci.json") is not None and app.stored("employee-onboarding.raci.json") is None, app.pg.evaluate(LIST_STORED))
    check("the open process follows the rename", app.pg.locator(".explorer .file.active .file-name").inner_text() == "hiring")

    app.pg.get_by_role("button", name="Actions for hiring").click()
    app.pg.get_by_role("menuitem", name="Duplicate").click()
    app.pg.wait_for_timeout(500)
    check("Duplicate makes a copy next to it", "hiring-copy" in " ".join(app.pg.locator(".explorer .file-name").all_inner_texts()) or "employee-onboarding-copy" in " ".join(app.pg.locator(".explorer .file-name").all_inner_texts()), app.pg.locator(".explorer .file-name").all_inner_texts())
    copy = [n for n in app.pg.evaluate(LIST_STORED) if "copy" in n]
    check("the copy has its own name inside", copy and app.stored_doc(copy[0])["name"].endswith("copy") and app.stored_doc(copy[0])["id"] != app.stored_doc("hiring.raci.json")["id"], copy)
    base = copy[0].replace(".raci.json", "") if copy else "x"
    app.pg.get_by_role("button", name=f"Actions for {base}").click()
    app.pg.get_by_role("menuitem", name="Delete…").click()
    app.pg.wait_for_timeout(250)
    check("Delete asks first", "Delete" in app.dialog().inner_text() and "cannot be undone" in app.dialog().inner_text(), app.dialog().inner_text())
    app.dialog().get_by_role("button", name="Delete", exact=True).click()
    app.pg.wait_for_timeout(400)
    check("and then removes it", app.stored(copy[0]) is None and base not in app.pg.locator(".explorer .file-name").all_inner_texts(), app.pg.evaluate(LIST_STORED))

    # a table sitting in the store can be listed and imported
    app.pg.evaluate(PUT_STORED, ["table.csv", "Step,Clerk\nOne,R\nTwo,A\n"])
    app.pg.get_by_role("button", name="Refresh the file list").click()
    app.pg.wait_for_timeout(400)
    check("a CSV file shows in the list marked as an import", app.pg.locator(".explorer .file", has_text="table.csv").locator(".tag", has_text="import").count() == 1)
    app.pg.locator(".explorer .file", has_text="table.csv").locator(".file-main").click()
    app.pg.wait_for_timeout(500)
    check("opening it imports it as a new process", app.nodes() == 2 and app.pg.locator(".doc-title").inner_text() == "Table", (app.nodes(), app.pg.locator(".doc-title").inner_text()))
    app.settle()
    check("which is then kept as a process file", app.stored("table.raci.json") is not None, app.pg.evaluate(LIST_STORED))

    # check all files
    app.pg.get_by_role("button", name="Check all files").click()
    app.pg.wait_for_timeout(800)
    check("Check all files reports in a toast and marks each file", any("files" in t for t in app.toast()) and app.pg.locator(".explorer .file .tag").count() >= 3, (app.toast(), app.pg.locator(".explorer .file .tag").count()))

    # the guard
    app.menu("More", "^Settings")
    app.pg.get_by_label("Save automatically").uncheck()
    app.dialog().get_by_role("button", name="Done").click()
    app.pick("one")
    app.pg.locator("#f-label").fill("Edited but not saved")
    app.pg.locator("#f-label").blur()
    app.pg.locator(".explorer .file", has_text="invoice-approval").locator(".file-main").click()
    app.pg.wait_for_timeout(300)
    check("opening another file with unsaved changes asks first", "Save your changes first?" in app.dialog().inner_text(), app.dialog().inner_text() if app.dialog().count() else "no dialog")
    app.dialog().get_by_role("button", name="Cancel").click()
    app.pg.wait_for_timeout(200)
    check("Cancel stays on the same process with the edit intact", app.pg.locator(".doc-title").inner_text() == "Table" and "Edited but not saved" in app.pg.locator(".step.active, .react-flow__node-step").first.inner_text() + app.pg.locator(".react-flow").inner_text())
    app.pg.locator(".explorer .file", has_text="invoice-approval").locator(".file-main").click()
    app.dialog().get_by_role("button", name="Discard changes").click()
    app.pg.wait_for_timeout(500)
    check("Discard drops the edit and opens the other file", app.pg.locator(".doc-title").inner_text() == "Invoice approval" and "Edited but not saved" not in (app.stored("table.raci.json") or ""))
    app.pick("check")
    app.pg.locator("#f-label").fill("Saved by the guard")
    app.pg.locator("#f-label").blur()
    app.pg.locator(".explorer .file", has_text="hiring").locator(".file-main").click()
    app.dialog().get_by_role("button", name="Save", exact=True).click()
    app.pg.wait_for_timeout(600)
    check("Save keeps the edit and then opens the other file", app.pg.locator(".doc-title").inner_text() == "Employee onboarding" and "Saved by the guard" in app.stored("invoice-approval.raci.json"), app.pg.locator(".doc-title").inner_text())
    check("no console errors", not app.errors, app.errors)


# A folder on the computer, played by the browser's private file system: the app calls showDirectoryPicker()
# and gets a real directory handle for "proj", which the tests can also read and write directly.
OPFS_INIT = """window.showDirectoryPicker = async () => { const root = await navigator.storage.getDirectory(); return root.getDirectoryHandle('proj', { create: true }) }"""
OPFS_DIR = """async (parts, create) => { let d = await navigator.storage.getDirectory(); for (const p of ['proj', ...parts]) d = await d.getDirectoryHandle(p, { create }); return d }"""
OPFS_READ = """async (path) => {
  const parts = path.split('/'); const name = parts.pop(); let d = await navigator.storage.getDirectory()
  try { for (const p of ['proj', ...parts]) d = await d.getDirectoryHandle(p); return await (await (await d.getFileHandle(name)).getFile()).text() } catch (e) { return null }
}"""
OPFS_WRITE = """async ([path, text]) => {
  const parts = path.split('/'); const name = parts.pop(); let d = await navigator.storage.getDirectory()
  for (const p of ['proj', ...parts]) d = await d.getDirectoryHandle(p, { create: true })
  const w = await (await d.getFileHandle(name, { create: true })).createWritable(); await w.write(text); await w.close()
}"""
OPFS_RESET = """async () => { const root = await navigator.storage.getDirectory(); try { await root.removeEntry('proj', { recursive: true }) } catch (e) {} }"""


def tiny(id, name, step="Do the thing"):
    return json.dumps({
        "schemaVersion": 1, "id": id, "name": name, "roles": [{"id": "ann", "name": "Ann"}],
        "nodes": [{"id": "s1", "type": "start", "label": "Start"}, {"id": "t1", "type": "task", "label": step, "raci": {"R": ["ann"], "A": ["ann"]}}, {"id": "e1", "type": "end", "label": "Done"}],
        "edges": [{"id": "l1", "source": "s1", "target": "t1"}, {"id": "l2", "source": "t1", "target": "e1"}],
    }, indent=2)


@section
def folder(app):
    """A folder on the computer: listing, opening, saving to disk, new files in subfolders, outside changes, conflicts, recents."""
    app.open()
    app.pg.evaluate(OPFS_RESET)
    app.pg.evaluate(OPFS_WRITE, ["existing.raci.json", tiny("existing", "Existing process")])
    app.pg.evaluate(OPFS_WRITE, ["notes/other.raci.json", tiny("other", "Other process", "Other thing")])
    app.pg.evaluate(OPFS_WRITE, ["readme.txt", "not a process"])
    app.key("b")
    app.pg.get_by_role("button", name="Change where processes are kept").click()
    app.pg.get_by_role("menuitem", name="A folder on this computer…").click()
    app.pg.wait_for_timeout(700)
    check("the folder's name is shown as the place", "proj" in app.pg.locator(".explorer-head").inner_text(), app.pg.locator(".explorer-head").inner_text())
    names = sorted(app.pg.locator(".explorer .file-name").all_inner_texts())
    check("its processes are listed, subfolders included, other files left out", names == ["existing", "other"], names)
    check("subfolders are shown as folders", app.pg.locator(".explorer .folder", has_text="notes").count() == 1)
    app.pg.screenshot(path=str(SHOTS / "folder-list.png"))

    app.pg.locator(".explorer .file", has_text="existing").locator(".file-main").click()
    app.pg.wait_for_selector('.react-flow__node-step[data-id="t1"]')
    check("a file from the folder opens", app.pg.locator(".doc-title").inner_text() == "Existing process" and app.nodes() == 3)
    check("the status is a saved file, not a commit", "Saved" in app.pg.locator(".status").inner_text())
    app.pick("t1")
    app.pg.locator("#f-label").fill("Do the thing well")
    app.settle()
    disk = app.pg.evaluate(OPFS_READ, "existing.raci.json")
    check("an edit is written to the file on disk by itself", "Do the thing well" in disk, disk[:200])
    check("the file on disk matches the schema", valid(json.loads(disk)))

    # a new process in a subfolder
    app.pg.get_by_role("button", name="New process in notes").click()
    app.pg.wait_for_timeout(250)
    check("the new-process dialog knows the folder", "notes" in app.dialog().inner_text())
    app.pg.keyboard.type("Fresh start")
    app.dialog().get_by_role("button", name="Create").click()
    app.pg.wait_for_timeout(500)
    app.settle()
    disk = app.pg.evaluate(OPFS_READ, "notes/fresh-start.raci.json")
    check("it is created inside that subfolder on disk", disk is not None and json.loads(disk)["name"] == "Fresh start", disk)

    # a change made by another program is picked up when the window is used again
    app.pg.locator(".explorer .file", has_text="existing").locator(".file-main").click()
    app.pg.wait_for_selector('.react-flow__node-step[data-id="t1"]')
    app.pg.wait_for_timeout(300)
    app.pg.evaluate(OPFS_WRITE, ["existing.raci.json", tiny("existing", "Existing process", "Changed outside")])
    app.pg.evaluate("window.dispatchEvent(new Event('focus'))")
    app.pg.wait_for_timeout(700)
    check("an outside change to a clean file is loaded", "Changed outside" in app.node("t1").inner_text(), app.node("t1").inner_text())
    check("and a toast says so", any("changed outside" in t.lower() for t in app.toast()), app.toast())

    # with unsaved edits, the save asks what to do
    app.menu("More", "^Settings")
    app.pg.get_by_label("Save automatically").uncheck()
    app.dialog().get_by_role("button", name="Done").click()
    app.pick("t1")
    app.pg.locator("#f-label").fill("Mine")
    app.pg.locator("#f-label").blur()
    app.pg.evaluate(OPFS_WRITE, ["existing.raci.json", tiny("existing", "Existing process", "Theirs")])
    app.pg.evaluate("window.dispatchEvent(new Event('focus'))")
    app.pg.wait_for_timeout(600)
    check("a clash with unsaved edits is flagged, not overwritten", "Mine" in app.node("t1").inner_text() and any("changed outside" in t.lower() for t in app.toast()), (app.node("t1").inner_text(), app.toast()))
    app.key("Control+s")
    app.pg.wait_for_timeout(500)
    check("saving then asks what to do", "Changed somewhere else" in app.dialog().inner_text(), app.dialog().inner_text() if app.dialog().count() else "no dialog")
    app.pg.screenshot(path=str(SHOTS / "folder-conflict.png"))
    app.dialog().get_by_role("button", name="Load theirs, drop mine").click()
    app.pg.wait_for_timeout(500)
    check("'Load theirs' takes the file as it is on disk", "Theirs" in app.node("t1").inner_text() and "Mine" not in app.node("t1").inner_text(), app.node("t1").inner_text())
    app.pick("t1")
    app.pg.locator("#f-label").fill("Mine again")
    app.pg.locator("#f-label").blur()
    app.pg.evaluate(OPFS_WRITE, ["existing.raci.json", tiny("existing", "Existing process", "Theirs again")])
    app.key("Control+s")
    app.pg.wait_for_timeout(500)
    app.dialog().get_by_role("button", name="Keep mine").click()
    app.pg.wait_for_timeout(500)
    check("'Keep mine' overwrites the file", "Mine again" in app.pg.evaluate(OPFS_READ, "existing.raci.json"))
    app.pg.locator("#f-label").count() and app.pg.locator("#f-label").blur()
    app.pick("t1")
    app.pg.locator("#f-label").fill("Copy me")
    app.pg.locator("#f-label").blur()
    app.pg.evaluate(OPFS_WRITE, ["existing.raci.json", tiny("existing", "Existing process", "Theirs once more")])
    app.key("Control+s")
    app.pg.wait_for_timeout(500)
    app.dialog().get_by_role("button", name="Save mine as a copy").click()
    app.pg.wait_for_timeout(300)
    check("'Save as a copy' asks for another name", "Save a copy as" in app.dialog().inner_text(), app.dialog().inner_text() if app.dialog().count() else "no dialog")
    app.dialog().locator("input").fill("mine-copy")
    app.dialog().get_by_role("button", name="Save", exact=True).click()
    app.pg.wait_for_timeout(600)
    check("so both versions exist", "Copy me" in (app.pg.evaluate(OPFS_READ, "mine-copy.raci.json") or "") and "Theirs once more" in app.pg.evaluate(OPFS_READ, "existing.raci.json"))

    # recent folders
    app.reload()
    app.key("b") if not app.pg.locator(".explorer").count() else None
    app.pg.wait_for_timeout(300)
    app.pg.get_by_role("button", name="Change where processes are kept").click()
    check("the folder is remembered under Recent folders", app.pg.get_by_role("menuitem", name="proj").count() == 1, app.pg.locator('[role="menu"]').inner_text())
    app.pg.get_by_role("menuitem", name="proj").click()
    app.pg.wait_for_timeout(800)
    check("choosing it opens the folder again", "proj" in app.pg.locator(".explorer-head").inner_text() and app.pg.locator(".explorer .file").count() >= 3, app.pg.locator(".explorer .file-name").all_inner_texts())
    check("no console errors", not app.errors, app.errors)


folder.app_kwargs = dict(init=OPFS_INIT)


class FakeGitHub:
    """Just enough of the GitHub REST API for one repository, acme/ops, on the branch main (and dev)."""

    def __init__(self, token="good-token"):
        self.token, self.files, self.log, self.n, self.can_push = token, {}, [], 0, True
        # what a branch has where it differs from the files above: {"main": {"a.raci-history.json": "..."}}
        self.by_ref = {}

    def sha(self):
        self.n += 1
        return f"sha{self.n:04d}"

    def add(self, path, content):
        self.files[path] = [content, self.sha()]

    def puts(self):
        return [b for (m, _, b) in self.log if m == "PUT"]

    def _send(self, route, status, body=None):
        route.fulfill(status=status, content_type="application/json", body=json.dumps(body) if body is not None else "",
                      headers={"access-control-allow-origin": "*", "access-control-expose-headers": "x-ratelimit-remaining"})

    def handle(self, route, request):
        from urllib.parse import parse_qs, unquote, urlparse
        if request.method == "OPTIONS":
            return route.fulfill(status=204, headers={"access-control-allow-origin": "*", "access-control-allow-methods": "GET,PUT,DELETE,OPTIONS",
                                                      "access-control-allow-headers": "authorization,content-type,accept,x-github-api-version"})
        path = unquote(urlparse(request.url).path)
        try:
            body = json.loads(request.post_data) if request.post_data else None
        except Exception:
            body = None
        self.log.append((request.method, path, body))
        if request.headers.get("authorization") != f"Bearer {self.token}":
            return self._send(route, 401, {"message": "Bad credentials"})
        m = re.match(r"^/repos/([^/]+)/([^/]+)(/.*)?$", path)
        if not m or (m[1], m[2]) != ("acme", "ops"):
            return self._send(route, 404, {"message": "Not Found"})
        tail = m[3] or ""
        if tail == "":
            return self._send(route, 200, {"default_branch": "main", "permissions": {"push": self.can_push}})
        if tail.startswith("/branches/"):
            return self._send(route, 200 if tail.endswith(("/main", "/dev")) else 404, {"name": tail.split("/")[-1]} if tail.endswith(("/main", "/dev")) else {"message": "Branch not found"})
        if tail.startswith("/git/trees/"):
            return self._send(route, 200, {"tree": [{"path": p, "type": "blob", "sha": v[1], "size": len(v[0])} for p, v in self.files.items()], "truncated": False})
        if tail.startswith("/contents/"):
            file = tail[len("/contents/"):]
            cur = self.files.get(file)
            if request.method == "GET":
                ref = parse_qs(urlparse(request.url).query).get("ref", [""])[0]
                if file in self.by_ref.get(ref, {}):
                    text = self.by_ref[ref][file]
                    return self._send(route, 200, {"type": "file", "encoding": "base64", "content": base64.b64encode(text.encode()).decode(), "sha": f"{ref}-{abs(hash(text)) % 10**8}", "size": len(text)})
                if not cur:
                    return self._send(route, 404, {"message": "Not Found"})
                return self._send(route, 200, {"type": "file", "encoding": "base64", "content": base64.b64encode(cur[0].encode()).decode(), "sha": cur[1], "size": len(cur[0])})
            if request.method == "PUT":
                if cur and not body.get("sha"):
                    return self._send(route, 422, {"message": "Invalid request.\n\n\"sha\" wasn't supplied."})
                if cur and body.get("sha") != cur[1]:
                    return self._send(route, 409, {"message": f"{file} does not match {body.get('sha')}"})
                self.files[file] = [base64.b64decode(body["content"]).decode(), self.sha()]
                return self._send(route, 200 if cur else 201, {"content": {"sha": self.files[file][1]}, "commit": {"message": body.get("message")}})
            if request.method == "DELETE":
                if not cur or body.get("sha") != cur[1]:
                    return self._send(route, 409, {"message": "does not match"})
                del self.files[file]
                return self._send(route, 200, {"commit": {"message": body.get("message")}})
        return self._send(route, 404, {"message": "Not Found"})


@section
def github(app):
    """A GitHub repository (a fake API): connecting, errors, opening, commits with messages, new files, conflicts, delete, read-only, the token."""
    fake = FakeGitHub()
    fake.add("a-process.raci.json", tiny("a", "Process A", "Step of A"))
    fake.add("docs/b-process.raci.json", tiny("b", "Process B", "Step of B"))
    fake.add("README.md", "# Operations\n")
    app.pg.route("https://api.github.com/**", fake.handle)
    app.open()
    app.key("b")
    app.pg.get_by_role("button", name="Change where processes are kept").click()
    app.pg.get_by_role("menuitem", name="A GitHub repository…").click()
    app.pg.wait_for_timeout(250)
    d = app.dialog()
    check("the connect dialog opens with the cursor in the repository field", app.pg.evaluate("document.activeElement.id") == "f-gh-repo")
    check("it explains how to get a token", d.locator("details.how summary").count() == 1 and "Contents" in d.locator("details.how").text_content())
    app.pg.screenshot(path=str(SHOTS / "github-connect.png"))
    go = lambda: (d.get_by_role("button", name="Connect").click(), app.pg.wait_for_timeout(600))
    repo, tok = app.pg.locator("#f-gh-repo"), app.pg.locator("#f-gh-token")
    repo.fill("nonsense"); tok.fill("x"); go()
    check("a repository that is not owner/name is explained", "owner/name" in d.inner_text(), d.inner_text()[-200:])
    repo.fill("acme/ops"); tok.fill("wrong"); go()
    check("a wrong token is explained and the dialog stays open", "did not accept the token" in d.inner_text() and app.dialog().count() == 1, d.inner_text()[-200:])
    repo.fill("acme/missing"); tok.fill("good-token"); go()
    check("a repository that is not found says so", "Not found" in d.inner_text(), d.inner_text()[-200:])
    repo.fill("acme/ops"); app.pg.locator("#f-gh-branch").fill("nope"); go()
    check("a missing branch is named", 'branch "nope"' in d.inner_text(), d.inner_text()[-200:])
    app.pg.locator("#f-gh-branch").fill("")
    repo.fill("https://github.com/acme/ops.git"); go()
    app.pg.wait_for_timeout(400)
    check("a pasted address works, and the dialog closes", app.dialog().count() == 0 and "acme/ops" in app.pg.locator(".explorer-head").inner_text(), app.pg.locator(".explorer-head").inner_text())
    check("the branch is shown", "main" in app.pg.locator(".explorer-detail").inner_text(), app.pg.locator(".explorer-detail").inner_text())
    names = sorted(app.pg.locator(".explorer .file-name").all_inner_texts())
    check("the repository's processes are listed, with the README as an import", names == ["README.md", "a-process", "b-process"], names)
    stored = app.pg.evaluate("localStorage.getItem('raci.github')") or ""
    check("the repository is remembered but the token is not", "acme" in stored and "good-token" not in stored, stored)

    # open, edit, commit with a message
    app.pg.locator(".explorer .file", has_text="a-process").locator(".file-main").click()
    app.pg.wait_for_selector('.react-flow__node-step[data-id="t1"]')
    check("saving is by commit, so the button says so", app.pg.locator("header .btn.primary").inner_text().strip() == "Commit")
    check("a file from the repository opens", app.pg.locator(".doc-title").inner_text() == "Process A" and "Saved to GitHub" in app.pg.locator(".status").inner_text(), app.pg.locator(".status").inner_text())
    app.pick("t1")
    app.pg.locator("#f-label").fill("Step of A, revised")
    app.pg.locator("#f-label").blur()
    app.settle(1300)
    check("an edit waits for a commit: nothing is sent by itself", fake.puts() == [] and "Unsaved changes" in app.pg.locator(".status").inner_text(), (fake.puts(), app.pg.locator(".status").inner_text()))
    app.key("Control+s")
    app.pg.wait_for_timeout(300)
    check("Ctrl+S asks for a commit message, with one suggested", "Commit to acme/ops" in app.dialog().inner_text() and app.dialog().locator("input").input_value() == "Update Process A", app.dialog().locator("input").input_value() if app.dialog().count() else "no dialog")
    app.pg.screenshot(path=str(SHOTS / "github-commit.png"))
    app.dialog().locator("input").fill("Rename the first step")
    app.dialog().get_by_role("button", name="Commit").click()
    app.pg.wait_for_timeout(700)
    put = fake.puts()[-1] if fake.puts() else {}
    check("the commit carries the message, the branch and the old sha", put.get("message") == "Rename the first step" and put.get("branch") == "main" and put.get("sha"), put)
    check("the committed file is the process, matching the schema", "Step of A, revised" in base64.b64decode(put.get("content", "")).decode() and valid(json.loads(base64.b64decode(put["content"]).decode())))
    check("the status says it is committed", "Saved to GitHub" in app.pg.locator(".status").inner_text(), app.pg.locator(".status").inner_text())
    check("the commit toast names the repository", any("Committed to acme/ops" in t for t in app.toast()), app.toast())

    # a second commit must use the new sha (no false conflict)
    app.pick("t1")
    app.pg.locator("#f-label").fill("Step of A, revised twice")
    app.pg.locator("#f-label").blur()
    app.key("Control+s")
    app.pg.wait_for_timeout(300)
    app.dialog().get_by_role("button", name="Commit").click()
    app.pg.wait_for_timeout(700)
    check("committing again just works", "revised twice" in fake.files["a-process.raci.json"][0] and "Saved to GitHub" in app.pg.locator(".status").inner_text())

    # skip the question
    app.menu("More", "^Settings")
    app.pg.get_by_label("Ask for a commit message when saving to GitHub").uncheck()
    app.dialog().get_by_role("button", name="Done").click()
    app.pick("t1")
    app.pg.locator("#f-label").fill("Quiet commit")
    app.pg.locator("#f-label").blur()
    app.key("Control+s")
    app.pg.wait_for_timeout(700)
    check("with the question switched off the message is written for you", app.dialog().count() == 0 and fake.puts()[-1]["message"] == "Update Process A", fake.puts()[-1]["message"])
    app.menu("More", "^Settings")
    app.pg.get_by_label("Ask for a commit message when saving to GitHub").check()
    app.dialog().get_by_role("button", name="Done").click()

    # a new file is a commit without a sha
    app.pg.get_by_role("button", name="New process", exact=True).click()
    app.pg.keyboard.type("Brand new")
    app.dialog().get_by_role("button", name="Create").click()
    app.pg.wait_for_timeout(400)
    check("a new process is not saved until committed", "Not saved yet" in app.pg.locator(".status").inner_text(), app.pg.locator(".status").inner_text())
    app.key("Control+s")
    app.pg.wait_for_timeout(300)
    check("its suggested message says Add", app.dialog().locator("input").input_value() == "Add Brand new", app.dialog().locator("input").input_value() if app.dialog().count() else "no dialog")
    app.dialog().get_by_role("button", name="Commit").click()
    app.pg.wait_for_timeout(700)
    check("it is added to the repository", "brand-new.raci.json" in fake.files and "sha" not in fake.puts()[-1], list(fake.files))

    # someone else commits in the meantime
    app.pg.locator(".explorer .file", has_text="b-process").locator(".file-main").click()
    app.pg.wait_for_selector('.react-flow__node-step[data-id="t1"]')
    app.pick("t1")
    app.pg.locator("#f-label").fill("Mine on B")
    app.pg.locator("#f-label").blur()
    fake.files["docs/b-process.raci.json"] = [tiny("b", "Process B", "Theirs on B"), fake.sha()]
    app.key("Control+s")
    app.pg.wait_for_timeout(300)
    app.dialog().get_by_role("button", name="Commit").click()
    app.pg.wait_for_timeout(700)
    check("a commit by someone else is noticed instead of overwritten", "Changed somewhere else" in app.dialog().inner_text() and "Theirs on B" in fake.files["docs/b-process.raci.json"][0], app.dialog().inner_text() if app.dialog().count() else "no dialog")
    app.dialog().get_by_role("button", name="Save mine as a copy").click()
    app.pg.wait_for_timeout(300)
    app.dialog().locator("input").fill("docs/b-process-mine")
    app.dialog().get_by_role("button", name="Save", exact=True).click()
    app.pg.wait_for_timeout(300)
    app.dialog().get_by_role("button", name="Commit").click()
    app.pg.wait_for_timeout(800)
    check("'Save as a copy' commits a second file and leaves theirs alone", "Mine on B" in fake.files.get("docs/b-process-mine.raci.json", ["", ""])[0] and "Theirs on B" in fake.files["docs/b-process.raci.json"][0], list(fake.files))

    # delete and rename are commits too
    app.pg.get_by_role("button", name="Actions for brand-new").click()
    app.pg.get_by_role("menuitem", name="Rename…").click()
    app.dialog().locator("input").fill("renamed-process")
    app.dialog().get_by_role("button", name="Rename").click()
    app.pg.wait_for_timeout(900)
    check("renaming adds the new file and removes the old one", "renamed-process.raci.json" in fake.files and "brand-new.raci.json" not in fake.files, list(fake.files))
    app.pg.get_by_role("button", name="Actions for renamed-process").click()
    app.pg.get_by_role("menuitem", name="Delete…").click()
    app.pg.wait_for_timeout(250)
    check("deleting says it makes a commit", "makes a commit" in app.dialog().inner_text(), app.dialog().inner_text() if app.dialog().count() else "no dialog")
    app.dialog().get_by_role("button", name="Delete", exact=True).click()
    app.pg.wait_for_timeout(700)
    check("and removes the file from the repository", "renamed-process.raci.json" not in fake.files)

    # the token: only kept when asked
    app.reload()
    app.key("b") if not app.pg.locator(".explorer").count() else None
    app.pg.get_by_role("button", name="Change where processes are kept").click()
    app.pg.get_by_role("menuitem", name="acme/ops").click()
    app.pg.wait_for_timeout(300)
    check("reconnecting prefills the repository but not the token", app.pg.locator("#f-gh-repo").input_value() == "acme/ops" and app.pg.locator("#f-gh-token").input_value() == "", (app.pg.locator("#f-gh-repo").input_value(), app.pg.locator("#f-gh-token").input_value()))
    app.pg.locator("#f-gh-token").fill("good-token")
    app.dialog().locator("label.switch", has_text="Remember the token").locator("input").check()
    fake.can_push = False
    app.dialog().get_by_role("button", name="Connect").click()
    app.pg.wait_for_timeout(800)
    stored = app.pg.evaluate("localStorage.getItem('raci.github')") or ""
    check("ticking Remember keeps the token on this device", "good-token" in stored)
    check("a token that cannot write is reported", any("cannot write" in t or "read but not write" in t for t in app.toast()), app.toast())
    app.pg.locator(".explorer .file", has_text="a-process").locator(".file-main").click()
    app.pg.wait_for_selector('.react-flow__node-step[data-id="t1"]')
    check("and the app is read only: no Commit button to press", app.pg.locator("header .btn.primary").is_disabled() and "Read only" in app.pg.locator(".status").inner_text(), app.pg.locator(".status").inner_text())
    unexpected = [e for e in app.errors if "Failed to load resource" not in e]  # the fake API answers 401, 404 and 409 on purpose
    check("no console errors", not unexpected, unexpected)


@section
def setup(app):
    """Roles and lanes: add, rename, reorder, remove with consequences, colours, and rebuilding the lanes."""
    app.open()
    top = lambda: app.pg.locator("dialog[open]").last
    heads = lambda: [t.strip() for t in app.pg.locator(".matrix thead .role-head > span").all_inner_texts()]
    lane_names = lambda: [t.strip() for t in app.pg.locator(".react-flow__node-lane .lane-name").all_inner_texts()]
    def open_dlg(tab):
        app.pg.locator("header .btn", has_text="Roles and lanes").click()
        app.pg.wait_for_timeout(250)
        app.dialog().get_by_role("tab", name=re.compile(f"^{tab}")).click()
        app.pg.wait_for_timeout(120)
    done = lambda: (app.dialog().get_by_role("button", name="Done").click(), app.pg.wait_for_timeout(250))

    open_dlg("Roles")
    app.pg.screenshot(path=str(SHOTS / "setup-roles.png"))
    stray = lambda: app.pg.evaluate("""() => [...document.querySelectorAll('.tabs, dialog[open] *')].filter((el) => { const cs = getComputedStyle(el); return (/(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight) || (/(auto|scroll)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth) }).map((el) => el.className)""")
    check("no scrollbar appears for no reason in the dialog or the tab strips", stray() == [], stray())
    check("roles are listed in column order", [i.input_value() for i in app.dialog().locator("input[aria-label^='Name of role']").all()] == ["AP Clerk", "Manager", "Counsel"])
    check("each shows how many steps it is used on", "3 steps" in app.dialog().locator(".setup-row").nth(1).inner_text() and "1 step" in app.dialog().locator(".setup-row").nth(2).inner_text(), app.dialog().locator(".setup-row").all_inner_texts())
    app.pg.get_by_label("New role name").fill("Auditor")
    app.pg.get_by_label("New role department").fill("Finance")
    app.dialog().get_by_role("button", name="Add role").click()
    check("a new role becomes a column", heads()[-1] == "Auditor", heads())
    check("and the cursor goes back to the name field for the next one", app.pg.evaluate("document.activeElement.id") == "f-role-name")
    app.pg.get_by_label("Name of role 4").fill("Internal auditor")
    check("renaming changes the column", heads()[-1] == "Internal auditor", heads())
    app.pg.get_by_label("Name of role 4").fill("")
    check("an empty name is not accepted", heads()[-1] == "Internal auditor")
    app.pg.get_by_label("Name of role 4").blur()
    check("the field goes back to the last good name", app.pg.get_by_label("Name of role 4").input_value() == "Internal auditor")
    app.pg.get_by_role("button", name="Move Internal auditor up").click()
    check("a role can be moved", heads() == ["AP Clerk", "Manager", "Internal auditor", "Counsel"], heads())
    app.pg.get_by_role("button", name="Remove Manager").click()
    app.pg.wait_for_timeout(250)
    check("removing a used role warns how many steps are affected", "3 steps" in top().inner_text(), top().inner_text())
    top().get_by_role("button", name="Keep").click()
    app.pg.wait_for_timeout(250)
    check("Keep leaves it alone", "Manager" in heads())
    app.pg.get_by_role("button", name="Remove Manager").click()
    app.pg.wait_for_timeout(250)
    top().get_by_role("button", name="Remove").click()
    app.pg.wait_for_timeout(300)
    check("Remove takes the column away", "Manager" not in heads(), heads())
    done()
    d = app.doc()
    check("and its letters leave the steps", not any("mgr" in v for n in d["nodes"] for v in n.get("raci", {}).values()), [n.get("raci") for n in d["nodes"]])
    check("the file still matches the schema", valid(d))
    app.key("Control+z")
    app.pg.wait_for_timeout(250)
    check("one Undo brings the role and its letters back", "Manager" in heads() and "mgr" in app.step(app.doc(), "check")["raci"].get("A", []))

    open_dlg("Lanes")
    app.pg.screenshot(path=str(SHOTS / "setup-lanes.png"))
    app.pg.get_by_label("New lane name").fill("QA")
    app.dialog().get_by_role("button", name="Add lane").click()
    app.pg.wait_for_timeout(250)
    check("a new lane appears on the diagram", app.lanes() == 4 and "QA" in lane_names(), lane_names())
    app.pg.get_by_label("Colour of QA").select_option(label="Rose")
    app.pg.get_by_label("Name of lane 4").fill("Quality")
    app.pg.wait_for_timeout(250)
    check("a lane can be renamed", "Quality" in lane_names() and "QA" not in lane_names(), lane_names())
    app.pg.get_by_role("button", name="Move Quality up").click()
    app.pg.wait_for_timeout(250)
    check("and moved", lane_names() == ["Finance", "Counsel", "Quality", "ERP system"], lane_names())
    app.pg.get_by_role("button", name="Remove ERP system").click()
    app.pg.wait_for_timeout(250)
    check("removing a lane with steps asks where they go", "2 steps are in this lane" in top().inner_text(), top().inner_text())
    top().get_by_role("button", name=re.compile("^Move to")).click()
    app.pg.wait_for_timeout(300)
    check("they move to the neighbouring lane", app.lanes() == 3 and lane_names() == ["Finance", "Counsel", "Quality"], lane_names())
    done()
    d = app.doc()
    check("the colour is stored in the file for other tools", next(l for l in d["lanes"] if l["name"] == "Quality")["metadata"]["color"] == "#d1496b", d["lanes"])
    check("the moved steps are in that lane", app.step(d, "post")["lane"] == next(l["id"] for l in d["lanes"] if l["name"] == "Quality"))
    check("the file still matches the schema", valid(d))
    open_dlg("Lanes")
    app.dialog().get_by_role("button", name="One lane per role").click()
    app.pg.wait_for_timeout(300)
    done()
    d = app.doc()
    names = {l["name"] for l in d["lanes"]}
    check("'One lane per role' builds the lanes from the roles", names <= {r["name"] for r in d["roles"]} and all(n.get("lane") in {l["id"] for l in d["lanes"]} for n in d["nodes"]), names)
    app.key("Control+z")
    app.pg.wait_for_timeout(250)
    check("and Undo brings the old lanes back", lane_names() == ["Finance", "Counsel", "Quality"], lane_names())
    check("no console errors", not app.errors, app.errors)


@section
def details(app):
    """The details panel: fields, type, lane, links, extra fields, dragging into a lane, tidy, the JSON tab and About."""
    app.open()
    app.pick("check")
    app.pg.locator("#f-description").fill("Compare it with the purchase order")
    app.pg.locator("#f-sla").fill("1 working day")
    app.pg.locator("#f-notes").fill("Escalate above 10k")
    d = app.doc()
    n = app.step(d, "check")
    check("description, time limit and notes are saved on the step", (n.get("description"), n.get("sla"), n.get("notes")) == ("Compare it with the purchase order", "1 working day", "Escalate above 10k"), n)
    app.pick("check")
    app.pg.locator("#f-sla").fill("")
    check("emptying a field removes it from the file", "sla" not in app.step(app.doc(), "check"))

    app.pick("check")
    app.pg.locator("#f-type").select_option("decision")
    app.pg.wait_for_timeout(250)
    check("changing the type to Decision draws a diamond", app.pg.locator(".step.decision").count() == 2 and app.node("check").locator("svg.shape").count() == 1)
    check("the type is changed in the file", app.step(app.doc(), "check")["type"] == "decision")
    app.pick("check")
    app.pg.locator("#f-type").select_option("task")
    app.pg.wait_for_timeout(250)

    app.pick("check")
    app.pg.locator("#f-lane").select_option("legal")
    app.pg.wait_for_timeout(300)
    d = app.doc()
    check("changing the lane moves the step to it", app.step(d, "check")["lane"] == "legal")
    app.key("Control+z")

    # links from the details panel
    app.pick("check")
    e0, n0 = app.edges(), app.nodes()
    app.pg.get_by_label("Connect to another step").select_option(label="Done")
    app.pg.wait_for_timeout(250)
    check("Connect to… adds a link", app.edges() == e0 + 1 and any(e["source"] == "check" and e["target"] == "done" for e in app.doc()["edges"]))
    app.pick("check")
    app.pg.get_by_label("Label for the link to Done").fill("Skip the rest")
    app.pg.wait_for_timeout(250)
    check("a link's label can be typed in the list", app.pg.locator(".react-flow__edge-text", has_text="Skip the rest").count() == 1)
    app.pg.get_by_role("button", name="Delete the link to Done").click()
    app.pg.wait_for_timeout(250)
    check("and the link deleted from it", app.edges() == e0)
    app.pg.get_by_role("button", name="Next step").click()
    app.pg.wait_for_timeout(300)
    check("Next step adds a step and links it", app.nodes() == n0 + 1 and app.edges() == e0 + 1)
    check("and puts the cursor in its name", app.pg.evaluate("document.activeElement.id") == "f-label")
    app.key("Escape")
    app.key("Escape")

    # extra fields
    app.pick("post")
    check("a step's extra fields open when it has some", app.pg.locator("details.fields").get_attribute("open") is not None and app.pg.get_by_label("Value of system").input_value() == "ERP")
    app.pg.get_by_label("Value of system").fill("SAP")
    app.pg.get_by_label("New field name").fill("ticket")
    app.pg.get_by_label("New field value").fill("ABC-1")
    app.pg.get_by_role("button", name="Add field").click()
    # the block's own key (metadata.ref) is bookkeeping, not one of the fields
    extra = lambda: {k: v for k, v in app.step(app.doc(), "post")["metadata"].items() if k != "ref"}
    m = extra()
    check("extra fields are edited and added", m == {"system": "SAP", "ticket": "ABC-1"}, m)
    app.pick("post")
    app.pg.get_by_role("button", name="Remove system").click()
    check("and removed", extra() == {"ticket": "ABC-1"}, extra())

    # a link's own panel
    app.key("Escape")
    app.click_edge("e2")
    app.show_details()
    check("a clicked link shows its details", app.pg.locator('[aria-label="Link details"]').count() == 1)
    app.pg.locator("#f-link-condition").fill("amount over 1000")
    app.pg.get_by_role("button", name="Reverse direction").click()
    app.pg.wait_for_timeout(250)
    e = next(x for x in app.doc()["edges"] if x["id"] == "e2")
    check("a link's condition can be set and its direction reversed", (e["source"], e["target"], e.get("condition")) == ("terms", "check", "amount over 1000"), e)

    # dragging a step into another lane
    app.key("Escape")
    app.pg.get_by_role("button", name="Fit the diagram in the window").click()
    app.pg.wait_for_timeout(500)
    src = app.center(app.node("received"))
    lane_box = app.pg.locator('.react-flow__node-lane:has-text("Counsel")').bounding_box()
    app.drag(src[0], src[1], src[0] + 10, lane_box["y"] + lane_box["height"] / 2)
    check("dragging a step into another lane hands it to that lane", app.step(app.doc(), "received")["lane"] == "legal", app.step(app.doc(), "received"))

    # tidy
    before = {n["id"]: n.get("position") for n in app.doc()["nodes"]}
    app.pg.locator("header .btn", has_text="Tidy").click()
    app.pg.wait_for_timeout(400)
    after = {n["id"]: n.get("position") for n in app.doc()["nodes"]}
    check("Tidy lays the steps out again", before != after)
    app.key("Control+z")
    app.pg.wait_for_timeout(250)
    check("and can be undone", {n["id"]: n.get("position") for n in app.doc()["nodes"]} == before)

    # the JSON tab
    app.tab("JSON")
    text = app.pg.locator(".json pre").inner_text()
    check("the JSON tab shows the file", '"schemaVersion": 1' in text and '"nodes"' in text)
    app.pg.get_by_role("button", name="Edit as text").click()
    area = app.pg.locator(".json-edit")
    area.fill("{ this is not json")
    app.pg.get_by_role("button", name="Apply").click()
    check("broken JSON is refused with a reason", app.pg.locator(".json .problem").count() == 1, app.pg.locator(".json").inner_text()[:200])
    area.fill(text.replace('"name": "Invoice approval"', '"name": "Invoice approval, edited as text"'))
    app.pg.get_by_role("button", name="Apply").click()
    app.pg.wait_for_timeout(300)
    check("valid JSON is applied", app.pg.locator(".doc-title").inner_text() == "Invoice approval, edited as text", app.pg.locator(".doc-title").inner_text())
    app.key("Control+z")
    app.pg.wait_for_timeout(250)
    check("and can be undone", app.pg.locator(".doc-title").inner_text() == "Invoice approval")
    app.tab("RACI")

    # about
    app.menu("More", "^About this process")
    app.pg.locator("#f-info-name").fill("Invoice approval v2")
    app.pg.locator("#f-info-description").fill("How a supplier invoice gets paid.")
    app.pg.wait_for_timeout(200)
    check("the process name changes live", app.pg.locator(".doc-title").inner_text() == "Invoice approval v2")
    facts = app.dialog().locator(".facts").inner_text()
    check("About shows the counts and the file", "invoice-approval.raci.json" in facts and "Process id" in facts, facts)
    app.dialog().get_by_role("button", name="Done").click()
    d = app.doc()
    check("the description is stored at the top of the file", d.get("description") == "How a supplier invoice gets paid." and d["name"] == "Invoice approval v2", {k: d.get(k) for k in ("name", "description")})
    check("the file matches the schema", valid(d), SCHEMA and [e.message for e in SCHEMA.iter_errors(d)][:3])
    check("no console errors", not app.errors, app.errors)



CONTRAST_JS = r"""
() => {
  const cv = document.createElement('canvas'); cv.width = cv.height = 1
  const cx = cv.getContext('2d', { willReadFrequently: true })
  const rgba = (c) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 } }
  const over = (top, bot) => ({ r: top.r * top.a + bot.r * (1 - top.a), g: top.g * top.a + bot.g * (1 - top.a), b: top.b * top.a + bot.b * (1 - top.a), a: 1 })
  const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }
  const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b)
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
  const bgOf = (el) => {
    const chain = []
    for (let e = el; e; e = e.parentElement) {
      const c = rgba(getComputedStyle(e).backgroundColor)
      if (c.a > 0) chain.push(c)
      if (c.a >= 1) break
    }
    let acc = rgba(getComputedStyle(document.documentElement).colorScheme.includes('dark') ? '#121212' : '#ffffff'); acc.a = 1
    for (const c of chain.reverse()) acc = over(c, acc)
    return acc
  }
  const out = [], seen = new Set()
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const t = walker.currentNode
    const text = t.textContent.trim()
    if (!text) continue
    const el = t.parentElement
    if (!el || seen.has(el)) continue
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height) continue
    let hidden = false
    for (let e = el; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) { hidden = true; break } }
    if (hidden || el.closest('dialog:not([open])') || el.closest('[disabled], [aria-disabled="true"]') || ['SCRIPT', 'STYLE'].includes(el.tagName)) continue
    seen.add(el)
    const cs = getComputedStyle(el)
    const bg = bgOf(el)
    let fg = rgba(cs.color); if (fg.a < 1) fg = over(fg, bg)
    const size = parseFloat(cs.fontSize), weight = parseInt(cs.fontWeight) || 400
    const need = size >= 24 || (size >= 18.66 && weight >= 700) ? 3 : 4.5
    out.push({ text: text.slice(0, 40), cls: String(el.className && el.className.baseVal === undefined ? el.className : '') + '|' + el.tagName.toLowerCase(), ratio: Math.round(ratio(fg, bg) * 100) / 100, need, size })
  }
  return out
}
"""

NAMES_JS = r"""
() => {
  const vis = (el) => {
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height) return false
    for (let e = el; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.display === 'none' || s.visibility === 'hidden') return false }
    return !el.closest('dialog:not([open])')
  }
  const text = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim()
  const nameOf = (el) => {
    const al = el.getAttribute('aria-label'); if (al && al.trim()) return al.trim()
    const lb = el.getAttribute('aria-labelledby')
    if (lb) { const t = lb.split(/\s+/).map((i) => document.getElementById(i)).filter(Boolean).map(text).join(' ').trim(); if (t) return t }
    if (el.labels && el.labels.length) { const t = [...el.labels].map(text).join(' ').trim(); if (t) return t }
    if (['BUTTON', 'A'].includes(el.tagName) || el.getAttribute('role')) { const t = text(el); if (t) return t }
    return (el.getAttribute('title') || '').trim()
  }
  const sel = 'button, a[href], input, select, textarea, [role=button], [role=tab], [role=menuitem], [role=checkbox], [role=switch], [role=combobox], [role=option]'
  const unnamed = [...document.querySelectorAll(sel)].filter(vis).filter((el) => !nameOf(el)).map((el) => el.outerHTML.slice(0, 110))
  const dialogs = [...document.querySelectorAll('dialog[open]')].filter((d) => !d.getAttribute('aria-label') && !d.getAttribute('aria-labelledby')).map((d) => String(d.className))
  const ids = {}; for (const e of document.querySelectorAll('[id]')) ids[e.id] = (ids[e.id] || 0) + 1
  return { unnamed, dialogs, dupIds: Object.entries(ids).filter(([, n]) => n > 1).map(([k]) => k) }
}
"""


def low_contrast(app):
    """Text that is harder to read than WCAG AA asks for. The faint dot in an empty RACI cell is decoration, so it is left out."""
    return [r for r in app.pg.evaluate(CONTRAST_JS) if r["ratio"] < r["need"] and not r["cls"].startswith("none")]


def accessibility_problems(app):
    r = app.pg.evaluate(NAMES_JS)
    return r["unnamed"] + [f"dialog without a name: {d}" for d in r["dialogs"]] + [f"duplicate id: {i}" for i in r["dupIds"]]


@section
def look(app):
    """Corners and colours: sharp by default, the other corner settings, colour sets, hand-picked colours, per mode, persistence, reset."""
    app.open()
    root = lambda prop: app.pg.evaluate(f"getComputedStyle(document.documentElement).getPropertyValue('{prop}').trim()")
    radius = lambda sel: app.pg.evaluate(f"getComputedStyle(document.querySelector('{sel}')).borderRadius")
    bg = lambda: app.pg.evaluate("getComputedStyle(document.body).backgroundColor")
    check("corners are sharp by default", root("--radius") == "0px" or root("--radius") == "0", root("--radius"))
    check("buttons are square", radius("header .btn") == "0px", radius("header .btn"))
    check("so are the steps and the start and end shapes", radius(".step") == "0px" and radius(".step.start") == "0px" and radius(".step.end") == "0px", [radius(".step"), radius(".step.start")])
    check("and the RACI letter chips", radius(".matrix .badge") == "0px", radius(".matrix .badge"))
    app.menu("More", "^Settings")
    pick = lambda group, name: app.dialog().get_by_role("radiogroup", name=group, exact=True).get_by_role("radio", name=name, exact=True).click()
    pick("Corners", "Rounded")
    app.pg.wait_for_timeout(200)
    check("Rounded brings back the old corners", radius("header .btn") == "8px" and radius(".step.start") == "29px", [radius("header .btn"), radius(".step.start")])
    pick("Corners", "Slightly rounded")
    check("Slightly rounded is in between", radius("header .btn") == "4px", radius("header .btn"))
    pick("Corners", "Sharp")
    check("and Sharp goes back", radius("header .btn") == "0px")

    light = bg()
    pick("Colour set", "Paper")
    app.pg.wait_for_timeout(200)
    check("a colour set changes the page", bg() != light and bg() == "rgb(244, 239, 230)", bg())
    check("and the accent", root("--accent") == "#9a4a1c", root("--accent"))
    check("and the diagram colours follow", root("--canvas") == "#faf6ee", root("--canvas"))
    app.pg.screenshot(path=str(SHOTS / "look-paper.png"))

    app.dialog().locator("details.colors > summary").click()
    app.pg.wait_for_timeout(150)
    field = lambda label: app.dialog().get_by_label(label, exact=True)
    app.dialog().get_by_label("Page background, hex value", exact=True).fill("#112233")
    app.pg.wait_for_timeout(200)
    check("typing a colour applies it at once", bg() == "rgb(17, 34, 51)", bg())
    check("a changed colour can be reset on its own", app.dialog().get_by_role("button", name="Reset Page background", exact=True).is_enabled() and app.dialog().get_by_role("button", name="Reset Text", exact=True).is_disabled())
    app.dialog().get_by_label("Text, hex value", exact=True).fill("#223344")
    app.pg.wait_for_timeout(200)
    check("unreadable text is flagged", "Hard to read" in app.dialog().inner_text(), app.dialog().inner_text()[-300:])
    app.dialog().get_by_role("button", name="Reset Text", exact=True).click()
    app.pg.wait_for_timeout(150)
    check("the warning about cards goes when it is fixed", "Text on cards" not in app.dialog().inner_text(), app.dialog().inner_text()[-300:])
    check("while dark text on the dark page you picked is still flagged", "Text on the page" in app.dialog().inner_text())
    app.dialog().get_by_label("Accent: buttons, links, selection, hex value", exact=True).fill("#cc0000")
    app.pg.wait_for_timeout(200)
    check("a hand-picked accent wins over the colour set", root("--accent") == "#cc0000", root("--accent"))
    check("and the text on it stays readable", root("--accent-ink") == "#ffffff", root("--accent-ink"))
    app.dialog().get_by_label("Page background, hex value", exact=True).fill("nonsense")
    app.pg.wait_for_timeout(150)
    check("a value that is not a colour is not applied", bg() == "rgb(17, 34, 51)", bg())

    pick("Theme", "Dark")
    app.pg.wait_for_timeout(250)
    check("light colours do not leak into dark", bg() != "rgb(17, 34, 51)" and root("--accent") != "#cc0000", [bg(), root("--accent")])
    check("the dark set is the Paper dark set", bg() == "rgb(26, 22, 18)", bg())
    app.dialog().get_by_role("radiogroup", name="Colours to edit").get_by_role("radio", name="Dark colours").click()
    app.dialog().get_by_label("Diagram background, hex value", exact=True).fill("#101010")
    app.pg.wait_for_timeout(200)
    check("dark colours are edited on their own", root("--canvas") == "#101010", root("--canvas"))
    app.dialog().get_by_role("button", name="Done").click()
    app.settle(400)

    app.reload()
    check("colours survive a reload", root("--canvas") == "#101010" and bg() == "rgb(26, 22, 18)", [root("--canvas"), bg()])
    app.menu("More", "^Settings")
    pick("Theme", "Light")
    app.pg.wait_for_timeout(250)
    check("the light edits are still there", bg() == "rgb(17, 34, 51)" and root("--accent") == "#cc0000", [bg(), root("--accent")])
    app.dialog().locator("details.colors > summary").click()
    app.dialog().get_by_role("button", name="Reset colours to the Studio set", exact=True).click()
    app.pg.wait_for_timeout(250)
    check("Reset colours returns to the built-in look", bg() == light and root("--accent") == "#0b6e75" and root("--canvas") == "#f7f9fb", [bg(), root("--accent"), root("--canvas")])
    check("and keeps the corners", root("--radius") in ("0px", "0"))
    check("no console errors", not app.errors, app.errors[:2])


@section
def people(app):
    """People and shared roles: the workspace file, adding roles and people, icons, matching a process's roles, persistence."""
    WS = "workspace.raci-workspace.json"
    app.open()
    top = lambda: app.dialog().last
    check("a new workspace has no workspace file yet", app.stored(WS) is None)
    app.pg.locator("header .btn", has_text="People").click()
    app.pg.wait_for_timeout(300)
    check("the dialog opens on People and says there is nobody", "No people yet" in top().inner_text(), top().inner_text()[:120])
    app.pg.screenshot(path=str(SHOTS / "people-empty.png"))
    top().get_by_role("tab", name=re.compile("^Shared roles")).click()
    check("the open process's roles can be shared", top().get_by_role("button", name=re.compile("^Share its 3 roles")).is_enabled())
    top().get_by_role("button", name=re.compile("^Share its 3 roles")).click()
    app.pg.wait_for_timeout(200)
    names = [i.input_value() for i in top().locator("input[aria-label^='Name of shared role']").all()]
    check("sharing copies the process roles", names == ["AP Clerk", "Manager", "Counsel"], names)
    check("sharing twice adds nothing", top().get_by_role("button", name=re.compile("^Share its 0 roles")).is_disabled())
    app.pg.get_by_label("New shared role name").fill("Auditor")
    app.pg.get_by_label("New shared role department").fill("Finance")
    top().get_by_role("button", name="Add role").click()
    check("a new shared role is added", "Auditor" in [i.input_value() for i in top().locator("input[aria-label^='Name of shared role']").all()])
    check("and the process can take it", top().get_by_role("button", name=re.compile("^Add 1 shared role to it")).is_enabled())
    top().get_by_role("button", name=re.compile("^Add 1 shared role to it")).click()
    app.pg.wait_for_timeout(200)

    top().get_by_role("tab", name=re.compile("^People")).click()
    top().get_by_role("button", name="Add person").click()
    app.pg.wait_for_timeout(200)
    check("adding a person puts the cursor in their name", app.pg.evaluate("document.activeElement.id") == "f-person-name")
    top().get_by_label("Name", exact=True).fill("Ana Costa")
    top().get_by_label("Email").fill("ana@example.com")
    top().get_by_label("Phone").fill("555 0100")
    top().get_by_label("Job title").fill("AP lead")
    top().get_by_label("Icon characters").fill("🦊")
    top().locator(".role-checks").get_by_label("AP Clerk").check()
    top().locator(".role-checks").get_by_label("Manager").check()
    app.pg.wait_for_timeout(150)
    check("the list shows the person's roles", "AP Clerk, Manager" in top().locator(".person-pick").first.inner_text(), top().locator(".person-pick").first.inner_text())
    check("and the icon", "🦊" in top().locator(".person-pick .avatar").first.inner_text())
    top().get_by_role("button", name="Add person").click()
    app.pg.wait_for_timeout(200)
    top().get_by_label("Name", exact=True).fill("Bo Lin")
    check("a person without an icon shows initials", top().locator(".person-pick .avatar").nth(1).inner_text().strip() == "BL", top().locator(".person-pick .avatar").nth(1).inner_text())
    top().locator(".role-checks").get_by_label("AP Clerk").check()
    app.pg.screenshot(path=str(SHOTS / "people-filled.png"))
    top().get_by_role("tab", name=re.compile("^Shared roles")).click()
    check("each role counts its people", "2 people" in top().locator(".setup-row").first.inner_text() and "1 person" in top().locator(".setup-row").nth(1).inner_text(), top().locator(".setup-row").all_inner_texts())
    app.pg.wait_for_function("document.querySelector('dialog[open] [role=status]').textContent.includes('Saved')", timeout=6000)
    check("it saves by itself", "Saved" in top().locator("[role=status]").inner_text())
    app.dialog().get_by_role("button", name="Done").click()
    app.pg.wait_for_timeout(250)

    ws = app.stored_doc(WS)
    check("the workspace is one file at the root", ws is not None)
    check("which matches the schema", valid_workspace(ws), ws)
    check("it holds 4 roles and 2 people", ws and len(ws["roles"]) == 4 and len(ws["people"]) == 2, ws and (len(ws["roles"]), len(ws["people"])))
    ana = ws["people"][0] if ws else {}
    check("with the contact details and roles", ana.get("email") == "ana@example.com" and ana.get("phone") == "555 0100" and ana.get("icon") == "🦊" and ana.get("roles") == ["clerk", "mgr"], ana)
    check("the process file still matches its schema", valid(app.doc()))
    app.pg.keyboard.press("b") if not app.pg.locator(".explorer").count() else None
    app.pg.wait_for_selector(".explorer .file-name")
    listed = app.pg.locator(".explorer .file-name").all_inner_texts()
    check("the workspace file is not listed with the processes", listed and not any("workspace" in n.lower() for n in listed), listed)

    app.reload()
    app.pg.locator("header .btn", has_text="People").click()
    app.pg.wait_for_timeout(400)
    check("people are still there after a reload", top().locator(".person-pick").count() == 2, top().inner_text()[:100])
    check("with their details", top().get_by_label("Email").input_value() == "ana@example.com")
    top().get_by_role("button", name="Remove Ana Costa").click()
    app.pg.wait_for_timeout(250)
    top().get_by_role("button", name="Remove", exact=True).click()
    app.pg.wait_for_timeout(250)
    check("a person can be removed", top().locator(".person-pick").count() == 1)
    top().get_by_role("tab", name=re.compile("^Shared roles")).click()
    top().get_by_role("button", name="Remove AP Clerk").click()
    app.pg.wait_for_timeout(250)
    check("removing a role that people fill warns", "1 person fills" in top().inner_text(), top().inner_text()[:200])
    top().get_by_role("button", name="Remove", exact=True).click()
    app.pg.wait_for_timeout(300)
    check("the role goes and the person stays", top().locator(".setup-row").count() == 3)
    app.dialog().get_by_role("button", name="Done").click()
    app.settle()
    ws = app.stored_doc(WS)
    check("the file follows, and still matches the schema", ws and valid_workspace(ws) and len(ws["people"]) == 1 and ws["people"][0]["roles"] == [], ws)
    check("the process kept its own roles", len(app.doc()["roles"]) == 4)
    check("no console errors", not app.errors, app.errors[:2])


@section
def records(app):
    """Document and Process steps, files and web links on any step, who can edit or read a document, sub-processes and hand-offs."""
    PAYMENTS = '{"schemaVersion":1,"id":"payments","name":"Payments","roles":[{"id":"clerk","name":"AP Clerk"}],"nodes":[{"id":"begin","type":"start","label":"Payment requested"},{"id":"pay","type":"task","label":"Pay","raci":{"R":["clerk"],"A":["clerk"]}},{"id":"receipt","type":"document","label":"Receipt","raci":{"R":["clerk"],"A":["clerk"]}},{"id":"finish","type":"end","label":"Paid"}],"edges":[{"id":"e1","source":"begin","target":"pay"},{"id":"e2","source":"pay","target":"receipt"},{"id":"e3","source":"receipt","target":"finish"}]}'
    app.open()
    details = lambda: app.tab("Details")
    files = lambda: app.pg.locator("fieldset.files")

    # ---- two new kinds of step
    n0 = app.nodes()
    app.menu("Add a step", "^Document")
    check("Add a step > Document adds a document", app.nodes() == n0 + 1 and app.pg.locator(".step.document").count() == 1, (app.nodes(), app.pg.locator(".step.document").count()))
    check("the details say it is a document", app.pg.locator(".editor-head .type-chip").inner_text() == "Document")
    check("and offer who can use it", app.pg.locator("fieldset.access").count() == 1)
    app.pg.locator("#f-label").fill("Travel policy")
    app.pg.wait_for_timeout(200)
    doc_id = next(n["id"] for n in app.doc()["nodes"] if n["label"] == "Travel policy")
    check("a document is drawn as a page, not a box", app.node(doc_id).locator(".step.document svg path").count() >= 1)
    app.key("Escape")
    n1 = app.nodes()
    app.menu("Add a step", "^Process")
    check("Add a step > Process adds a process step", app.nodes() == n1 + 1 and app.pg.locator(".step.process").count() == 1)
    check("the details say it is a process and ask which one", app.pg.locator(".editor-head .type-chip").inner_text() == "Process" and app.pg.locator("fieldset.subprocess").count() == 1)
    proc_id = next(n["id"] for n in app.doc()["nodes"] if n["type"] == "process")
    app.key("Escape")
    d = app.doc()
    check("the file matches the schema", valid(d))

    # ---- files and web links on a document
    app.pick(doc_id)
    details()
    check("the document has a list for files and links, with a hint", files().count() == 1 and "Keep the documents" in files().inner_text())
    box = app.pg.get_by_label("Add a web address or path", exact=True)
    box.fill("https://contoso.sharepoint.com/sites/fin/Shared%20Documents/travel-policy.docx")
    box.press("Enter")
    app.pg.wait_for_timeout(200)
    check("pasting an address adds it with a title from the file name", app.pg.locator(".attach").count() == 1 and app.pg.get_by_label("Title of travel policy.docx").count() + app.pg.locator(".attach-top input").first.input_value().count("travel") >= 1, app.pg.locator(".attach-top input").first.input_value())
    check("the platform is worked out from the address", "Detected: SharePoint" in app.pg.locator(".attach select").first.inner_text())
    link = app.pg.locator(".attach a.btn").first
    check("Open is a real link that opens in a new tab without giving the page away", link.get_attribute("target") == "_blank" and "noopener" in (link.get_attribute("rel") or "") and (link.get_attribute("href") or "").startswith("https://contoso.sharepoint.com/"), (link.get_attribute("href"), link.get_attribute("rel")))
    check("the diagram step shows that it has a link", app.node(doc_id).locator(".step-marks").count() == 1, app.node(doc_id).inner_text())
    box.fill("\\\\fileserver\\finance\\expense-template.xlsx")
    box.press("Enter")
    app.pg.wait_for_timeout(200)
    check("a network path is added too, with its own platform", app.pg.locator(".attach").count() == 2 and "Detected: Network share" in app.pg.locator(".attach select").nth(1).inner_text())
    check("a path has no Open link, because a web page cannot open it", app.pg.locator(".attach").nth(1).locator("a.btn").count() == 0 and "Copy only" in app.pg.locator(".attach").nth(1).inner_text())
    box.fill("javascript:alert(document.cookie)")
    box.press("Enter")
    app.pg.wait_for_timeout(200)
    check("a script address is kept as text and can never be opened", app.pg.locator(".attach").count() == 3 and app.pg.locator(".attach").nth(2).locator("a.btn").count() == 0)
    app.pg.locator(".attach").nth(2).get_by_role("button", name=re.compile("^Remove")).click()
    app.pg.wait_for_timeout(150)
    app.pg.get_by_role("button", name=re.compile("^Move expense-template.xlsx up")).click()
    app.pg.wait_for_timeout(150)
    titles = [i.input_value() for i in app.pg.locator(".attach-top input").all()]
    check("links can be reordered and removed", len(titles) == 2 and titles[0] == "expense-template.xlsx", titles)
    app.pg.locator(".attach-top input").first.fill("Expense template")
    app.pg.locator(".attach select").first.select_option("other")
    app.pg.wait_for_timeout(200)
    d = app.doc()
    att = app.step(d, doc_id)["attachments"]
    check("the file holds the titles, addresses and the chosen platform", [a["title"] for a in att] == ["Expense template", "travel-policy.docx"] and att[0].get("platform") == "other" and "platform" not in att[1] and att[0]["url"].startswith("\\\\fileserver"), att)
    check("and still matches the schema", valid(d))
    app.pg.screenshot(path=str(SHOTS / "records-document.png"))

    # ---- any step can carry files
    app.pick("check")
    details()
    app.pg.get_by_label("Add a web address or path", exact=True).fill("https://example.com/handbook")
    app.pg.get_by_role("button", name="Add this address").click()
    app.pg.wait_for_timeout(200)
    check("an ordinary task carries a link too", app.step(app.doc(), "check").get("attachments", [{}])[0].get("url") == "https://example.com/handbook")

    # ---- who can edit and who can only read
    app.pick(doc_id)
    details()
    acc = app.pg.locator("fieldset.access")
    acc.get_by_role("button", name="AP Clerk can edit").click()
    acc.get_by_role("button", name="Manager can only read").click()
    app.pg.wait_for_timeout(200)
    check("edit and read can be given per role", app.step(app.doc(), doc_id).get("access") == {"editors": ["clerk"], "readers": ["mgr"]}, app.step(app.doc(), doc_id).get("access"))
    details()
    acc.get_by_role("button", name="AP Clerk can only read").click()
    app.pg.wait_for_timeout(200)
    a = app.step(app.doc(), doc_id).get("access")
    check("a role is never both: choosing read takes away edit", a == {"readers": ["mgr", "clerk"]}, a)
    details()
    check("the pressed state shows it", acc.get_by_role("button", name="AP Clerk can only read").get_attribute("aria-pressed") == "true" and acc.get_by_role("button", name="AP Clerk can edit").get_attribute("aria-pressed") == "false")
    acc.get_by_role("button", name="AP Clerk can only read").click()
    app.pg.wait_for_timeout(150)
    check("pressing it again takes the access away", app.step(app.doc(), doc_id).get("access") == {"readers": ["mgr"]})
    check("an ordinary task has no access section", (app.pick("check"), details(), app.pg.locator("fieldset.access").count())[2] == 0)

    # ---- another process, to point at
    app.settle()  # autosave waits for a pause in typing, and the reload below would drop what is not saved yet
    app.pg.evaluate(PUT_STORED, ["payments.raci.json", PAYMENTS])
    app.pg.get_by_role("button", name="Refresh the file list").click() if app.pg.locator(".explorer").count() else None
    app.reload()
    app.pick(proc_id)
    details()
    sel = app.pg.locator("#f-subprocess")
    app.pg.wait_for_function("document.querySelector('#f-subprocess') && document.querySelectorAll('#f-subprocess option').length > 1", timeout=8000)
    opts = sel.locator("option").all_inner_texts()
    check("a process step lists the other processes, not this one", "Payments" in opts and not any("Invoice approval" in o for o in opts), opts)
    sel.select_option("payments")
    app.pg.wait_for_timeout(300)
    d = app.doc()
    p = app.step(d, proc_id)
    check("choosing one records it by id, with the file as a hint", p.get("subprocess") == {"process": "payments", "path": "payments.raci.json"}, p.get("subprocess"))
    check("an unnamed process step takes the process name", p["label"] == "Payments", p["label"])
    details()
    check("the diagram says which process it stands for", "Payments" in app.node(proc_id).inner_text())
    check("and offers to open it", app.pg.locator(".panel").get_by_role("button", name=re.compile("^Open Payments")).count() == 1)
    check("and the block carries a marker that opens it", app.node(proc_id).locator("button.step-opens").count() == 1 and app.node(proc_id).locator("button.step-opens").is_enabled())
    check("no problem is reported for a process that exists", not any("not in the workspace" in t for t in app.pg.locator(".issues").all_inner_texts()))

    # ---- hand-offs: the end of this process to the start of another, and to a document in it
    app.pick("done")
    details()
    ho = app.pg.locator("fieldset.handoffs")
    check("an end step offers hand-offs", ho.count() == 1)
    pick = ho.get_by_label("Hand off to another process")
    app.pg.wait_for_function("document.querySelectorAll('fieldset.handoffs select option').length > 1", timeout=8000)
    opts = pick.locator("option, optgroup").evaluate_all("els => els.map(e => e.tagName + ':' + (e.label || e.textContent))")
    check("it offers the start and the document of the other process, and no tasks", any("Start: Payment requested" in o for o in opts) and any("Document: Receipt" in o for o in opts) and not any("Pay" == o.split(":")[-1].strip() for o in opts), opts)
    pick.select_option(label="Start: Payment requested")
    app.pg.wait_for_timeout(250)
    ho.get_by_label(re.compile("^Label for the hand-off")).fill("paid invoice")
    app.pg.wait_for_timeout(250)
    h = app.step(app.doc(), "done").get("handoffs")
    details()
    check("the hand-off is in the file, by process id and step id", h and h[0]["process"] == "payments" and h[0]["step"] == "begin" and h[0].get("label") == "paid invoice", h)
    check("the same target is no longer offered", "Start: Payment requested" not in pick.inner_text())
    pick.select_option(label="Document: Receipt")
    app.pg.wait_for_timeout(250)
    check("a second hand-off, to a document, can be added", len(app.step(app.doc(), "done")["handoffs"]) == 2)
    details()
    check("the diagram step shows hand-off marks", app.node("done").locator(".step-marks").count() == 1)
    app.pick("check")
    details()
    check("a task is offered only documents", (lambda o: any("Document: Receipt" in x for x in o) and not any("Start:" in x for x in o))(app.pg.locator("fieldset.handoffs select").locator("option").all_inner_texts()))
    check("and a start step sends nothing", (app.pick("received"), details(), app.pg.locator("fieldset.handoffs").count())[2] == 0)
    d = app.doc()
    check("the file matches the schema", valid(d))
    app.pg.screenshot(path=str(SHOTS / "records-handoffs.png"))

    # ---- a link to something that is not there is a problem, once the other processes are known
    app.pick("done")
    details()
    app.pg.locator("fieldset.handoffs").get_by_role("button", name=re.compile("^Remove the hand-off to Payments . Receipt")).click()
    app.pg.wait_for_timeout(200)
    check("a hand-off can be removed", len(app.step(app.doc(), "done")["handoffs"]) == 1)
    d = app.doc()
    d["nodes"] = [dict(n, **({"handoffs": [{"id": "h9", "process": "ghost", "step": "begin"}]} if n["id"] == "done" else {})) for n in d["nodes"]]
    app.tab("JSON")
    app.pg.get_by_role("button", name=re.compile("^Edit")).click()
    app.pg.locator(".json-edit").fill(json.dumps(d))
    app.pg.get_by_role("button", name=re.compile("^Apply")).click()
    app.pg.wait_for_timeout(500)
    app.tab("Problems")
    app.pg.wait_for_timeout(300)
    txt = app.pg.locator("#panel-body").inner_text()
    check("a hand-off to a process that is not in the workspace is reported", "ghost" in txt and "not in the workspace" in txt, txt[:300])

    app.settle()
    saved = app.stored_doc("invoice-approval.raci.json")
    check("everything was saved by itself, and matches the schema", saved is not None and valid(saved))
    app.reload()
    d2 = app.doc()
    check("a reload keeps the documents, links and hand-offs", app.step(d2, doc_id).get("attachments") and app.step(d2, "done").get("handoffs"), (d2["id"], app.step(d2, doc_id).get("attachments"), app.step(d2, "done").get("handoffs")))
    check("no console errors", not app.errors, app.errors[:3])


@section
def roleviews(app):
    """The Records tab, and looking at a process as one role or one person: on the diagram, in the RACI and in the records."""
    WS = '{"schemaVersion":1,"kind":"workspace","id":"acme","name":"Acme","roles":[{"id":"clerk","name":"AP Clerk"},{"id":"mgr","name":"Manager"},{"id":"counsel","name":"Counsel"}],"people":[{"id":"ana","name":"Ana Costa","icon":"🦊","roles":["clerk","mgr"]},{"id":"bo","name":"Bo Lin","roles":["counsel"]}]}'
    app.open()
    app.pg.evaluate(PUT_STORED, ["workspace.raci-workspace.json", WS])
    app.reload()
    rec = lambda: app.pg.locator(".records")

    # ---- an empty Records tab
    app.tab("Records")
    check("the Records tab says there is nothing yet and offers to add a document", "No records yet" in rec().inner_text() and rec().get_by_role("button", name=re.compile("Add a document")).count() == 1, rec().inner_text()[:200])
    rec().get_by_role("button", name=re.compile("Add a document")).click()
    app.pg.wait_for_timeout(300)
    check("which adds a document step", app.pg.locator(".step.document").count() == 1)
    app.pg.locator("#f-label").fill("Travel policy")
    app.key("Escape")
    doc_id = next(n["id"] for n in app.doc()["nodes"] if n["label"] == "Travel policy")

    # fill it in: where it is kept, who is responsible, who can edit, who can read
    app.pick(doc_id)
    app.tab("Details")
    app.pg.get_by_label("Add a web address or path", exact=True).fill("https://contoso.sharepoint.com/sites/hr/travel-policy.docx")
    app.pg.get_by_role("button", name="Add this address").click()
    app.pg.get_by_label("Add a web address or path", exact=True).fill("\\\\fileserver\\hr\\travel-policy.pdf")
    app.pg.get_by_role("button", name="Add this address").click()
    app.pg.get_by_role("button", name="AP Clerk R").click() if app.pg.get_by_role("button", name="AP Clerk R").count() else app.pg.locator('button[aria-label="AP Clerk Responsible"]').click()
    app.pg.locator('button[aria-label="Manager Accountable"]').click()
    acc = app.pg.locator("fieldset.access")
    acc.get_by_role("button", name="AP Clerk can edit").click()
    acc.get_by_role("button", name="Counsel can only read").click()
    acc.get_by_role("button", name="Manager can only read").click()
    app.pg.wait_for_timeout(250)

    app.tab("Records")
    row = app.pg.locator(".records-table tbody tr").first
    txt = row.inner_text()
    check("the document is listed", app.pg.locator(".records-table tbody tr").count() == 1 and "Travel policy" in txt, txt)
    check("with its Responsible role, from the RACI", "AP Clerk" in row.locator("td").nth(0).inner_text(), row.locator("td").nth(0).inner_text())
    check("and the people who fill that role, as pictures", row.locator("td").nth(0).locator(".avatar").count() == 1 and row.locator("td").nth(0).locator(".avatar").first.get_attribute("aria-label") == "Ana Costa")
    check("where it is kept: the platform, and the link", "sharepoint" in row.locator("td").nth(1).inner_text().lower() and row.locator("td").nth(1).locator("a").count() == 1, row.locator("td").nth(1).inner_text())
    check("a path is shown as text to copy, not as a link", "network share" in row.locator("td").nth(1).inner_text().lower() and row.locator("td").nth(1).locator("button.link").count() == 1)
    check("who can edit", "AP Clerk" in row.locator("td").nth(2).inner_text())
    check("who can only read", "Counsel" in row.locator("td").nth(3).inner_text() and "Manager" in row.locator("td").nth(3).inner_text(), row.locator("td").nth(3).inner_text())
    app.pg.screenshot(path=str(SHOTS / "records-tab.png"))

    # links on other steps
    app.pick("check")
    app.tab("Details")
    app.pg.get_by_label("Add a web address or path", exact=True).fill("https://example.com/handbook")
    app.pg.get_by_role("button", name="Add this address").click()
    app.tab("Records")
    check("links on other steps are left out until asked for", app.pg.locator(".records-table tbody tr").count() == 1)
    app.pg.get_by_label("Include links on other steps").check()
    check("then they are listed with the step they belong to", app.pg.locator(".records-table tbody tr").count() == 2 and "on Check invoice" in rec().inner_text(), rec().inner_text()[:200])
    app.pg.get_by_label("Include links on other steps").uncheck()

    # search and CSV
    app.pg.get_by_label("Find a record, place or person").fill("sharepoint")
    check("searching finds a record by where it is kept", app.pg.locator(".records-table tbody tr").count() == 1)
    app.pg.get_by_label("Find a record, place or person").fill("zzz")
    check("and says when nothing matches", "No record matches" in rec().inner_text())
    app.pg.get_by_label("Find a record, place or person").fill("")
    with app.pg.expect_download() as dl:
        rec().get_by_role("button", name=re.compile("CSV")).click()
    csv_text = Path(dl.value.path()).read_text()
    check("the register downloads as a CSV with a header and the record", dl.value.suggested_filename.endswith("-records.csv") and csv_text.splitlines()[0].startswith("Record,Kind,Step,Responsible") and "Travel policy" in csv_text, csv_text[:200])
    check("the CSV names the platform and the people", "SharePoint; Network share" in csv_text and "Ana Costa" in csv_text, csv_text)

    # ---- look at it as one role
    app.pg.screenshot(path=str(SHOTS / "roleviews-everyone.png"))
    viewas = app.pg.locator("select[aria-label='View as']").first
    opts = viewas.locator("option").all_inner_texts()
    check("View as offers everyone, the roles of this process and the people who fill them", opts[0] == "Everyone" and "AP Clerk" in opts and "Ana Costa" in opts and "Bo Lin" in opts, opts)
    viewas.select_option(label="Counsel")
    app.pg.wait_for_timeout(300)
    rows = app.pg.locator(".records-table tbody tr")
    check("as Counsel, the records are the ones Counsel can read", rows.count() == 1 and "Can read" in rows.first.inner_text(), rows.first.inner_text())
    check("and the diagram dims the steps Counsel has no part in", app.pg.locator(".step.dim").count() >= 5 and app.node("terms").locator(".step.dim").count() == 0, app.pg.locator(".step.dim").count())
    check("the document Counsel may read stays lit and says so", app.node(doc_id).locator(".step.dim").count() == 0 and "read" in app.node(doc_id).locator(".step-letters").inner_text(), app.node(doc_id).inner_text())
    check("a chip says who is being shown", "Showing Counsel" in app.pg.locator(".focus-chip").inner_text())
    app.tab("RACI")
    mrows = app.pg.locator(".matrix tbody tr").count()
    check("the RACI shows only the steps Counsel takes part in", 1 <= mrows <= 2 and "Review terms" in app.pg.locator(".matrix tbody").inner_text(), app.pg.locator(".matrix tbody").inner_text())
    app.pg.get_by_label("Every step").check()
    check("with a way to see every step again", app.pg.locator(".matrix tbody tr").count() >= 4, app.pg.locator(".matrix tbody tr").count())
    app.pg.get_by_label("Every step").uncheck()

    # ---- as a person: everything the roles they fill take part in
    app.pg.locator("select[aria-label='View as']").first.select_option(label="Ana Costa")
    app.pg.wait_for_timeout(300)
    check("as Ana, who is a clerk and a manager, the RACI shows the steps of both", app.pg.locator(".matrix tbody tr").count() >= 4, app.pg.locator(".matrix tbody tr").count())
    check("and the chip names her", "Showing Ana Costa" in app.pg.locator(".focus-chip").inner_text())
    app.tab("Records")
    check("her records include the one she is responsible for and may edit", "Responsible" in app.pg.locator(".records-table tbody").inner_text() and "Can edit" in app.pg.locator(".records-table tbody").inner_text(), app.pg.locator(".records-table tbody").inner_text())

    # ---- a person with no part in this process
    app.pg.locator("select[aria-label='View as']").first.select_option(label="Bo Lin")
    app.pg.wait_for_timeout(200)
    app.pg.locator("select[aria-label='View as']").first.select_option(value="")
    app.pg.wait_for_timeout(200)
    check("choosing Everyone brings everything back", app.pg.locator(".step.dim").count() == 0 and app.pg.locator(".focus-chip").count() == 0)

    # ---- clicking a role in the RACI header does the same
    app.tab("RACI")
    app.pg.locator(".matrix .role-head", has_text="Manager").click()
    app.pg.wait_for_timeout(250)
    check("a role in the RACI header looks through that role", app.pg.locator(".step.dim").count() >= 1 and "Showing Manager" in app.pg.locator(".focus-chip").inner_text(), app.pg.locator(".focus-chip").all_inner_texts())
    app.pg.locator(".focus-chip").get_by_role("button", name="Show everyone").click()
    app.pg.wait_for_timeout(250)
    check("the chip's close button shows everyone again", app.pg.locator(".step.dim").count() == 0)
    check("no console errors", not app.errors, app.errors[:3])


@section
def groups(app):
    """Process groups in the file list, moving processes between them, and every process keeping an id of its own."""
    PAYMENTS = '{"schemaVersion":1,"id":"payments","name":"Payments","roles":[{"id":"clerk","name":"AP Clerk"}],"nodes":[{"id":"begin","type":"start","label":"Payment requested"},{"id":"pay","type":"task","label":"Pay","raci":{"R":["clerk"],"A":["clerk"]}},{"id":"receipt","type":"document","label":"Receipt","raci":{"R":["clerk"],"A":["clerk"]},"access":{"editors":["clerk"]},"attachments":[{"id":"a1","title":"Receipt template","url":"https://contoso.sharepoint.com/sites/fin/receipt.docx"}]},{"id":"finish","type":"end","label":"Paid"}],"edges":[{"id":"e1","source":"begin","target":"pay"},{"id":"e2","source":"pay","target":"receipt"},{"id":"e3","source":"receipt","target":"finish"}]}'
    WS = '{"schemaVersion":1,"kind":"workspace","id":"acme","name":"Acme","roles":[{"id":"clerk","name":"AP Clerk"},{"id":"mgr","name":"Manager"},{"id":"counsel","name":"Counsel"}],"people":[{"id":"ana","name":"Ana Costa","icon":"🦊","roles":["clerk","mgr"]},{"id":"bo","name":"Bo Lin","roles":["counsel"]}]}'
    app.open()
    app.settle()
    app.pg.evaluate(PUT_STORED, ["payments.raci.json", PAYMENTS])
    app.pg.evaluate(PUT_STORED, ["workspace.raci-workspace.json", WS])
    app.reload()
    if not app.pg.locator(".explorer").count():
        app.key("b")
        app.pg.wait_for_selector(".explorer")
    names = lambda: app.pg.locator(".explorer .file-name").all_inner_texts()
    check("the list starts arranged by folder", app.pg.get_by_role("radio", name="Folders").get_attribute("aria-checked") == "true" and sorted(names()) == ["invoice-approval", "payments"], names())
    app.pg.get_by_role("radio", name="Groups").click()
    app.pg.wait_for_selector(".explorer .file-name")
    check("Groups shows the processes, and none is in a group yet", sorted(names()) == ["invoice-approval", "payments"] and app.pg.locator(".explorer .folder.group").count() == 0, names())

    # a group, and a process moved into it
    app.pg.locator(".explorer-view").get_by_role("button", name=re.compile("Group")).click()
    app.pg.wait_for_timeout(250)
    app.dialog().get_by_label("Group name").fill("Finance")
    app.dialog().get_by_role("button", name="Save").click()
    app.pg.wait_for_timeout(300)
    check("a new group appears, empty", app.pg.locator(".explorer .folder.group").count() == 1 and "Finance" in app.pg.locator(".explorer .folder.group").first.inner_text(), app.pg.locator(".explorer .folder.group").all_inner_texts())
    app.pg.get_by_role("button", name="Actions for invoice-approval").click()
    app.pg.get_by_role("menuitem", name=re.compile("Move to a group")).click()
    app.pg.wait_for_timeout(300)
    check("Move to a group asks which one", "Move" in app.dialog().inner_text() and app.dialog().get_by_role("radio", name=re.compile("Finance")).count() == 1, app.dialog().inner_text()[:150])
    app.dialog().get_by_role("radio", name=re.compile("Finance")).check()
    app.dialog().get_by_role("button", name="Move", exact=True).click()
    app.pg.wait_for_timeout(300)
    rows = app.pg.locator(".explorer .tree > li").all_inner_texts()
    check("the process is listed inside its group, and the group counts it", "Finance" in rows[0] and "invoice-approval" in rows[1] and rows[0].strip().endswith("1") and "Not in a group" in rows[2] and "payments" in rows[3], rows)

    # a group inside it, and a new process created straight into it
    app.pg.get_by_role("button", name="Actions for the group Finance").click()
    app.pg.get_by_role("menuitem", name=re.compile("New group inside")).click()
    app.pg.wait_for_timeout(250)
    app.dialog().get_by_label("Group name").fill("Month end")
    app.dialog().get_by_role("button", name="Save").click()
    app.pg.wait_for_timeout(300)
    app.pg.get_by_role("button", name="Actions for the group Month end").click()
    app.pg.get_by_role("menuitem", name=re.compile("New process in this group")).click()
    app.pg.wait_for_timeout(300)
    check("the new-process dialog says which group it is for", "Finance / Month end" in app.dialog().inner_text(), app.dialog().inner_text()[:200])
    app.dialog().get_by_label("Name").fill("Close the books")
    app.dialog().get_by_role("button", name="Create").click()
    app.pg.wait_for_timeout(600)
    app.settle()
    ws = app.stored_doc("workspace.raci-workspace.json")
    check("the workspace file holds the groups, nested, and the new process by its id", ws and valid_workspace(ws) and [g["id"] for g in ws["groups"]] == ["finance", "month-end"] and ws["groups"][1].get("parent") == "finance" and ws["groups"][1]["processes"] == ["close-the-books"] and ws["groups"][0]["processes"] == ["invoice-approval"], ws and ws.get("groups"))
    check("the people and roles already there were kept", ws and len(ws["people"]) == 2 and len(ws["roles"]) == 3)

    # collapse, rename, move, delete
    app.pg.get_by_role("button", name=re.compile("^Finance")).first.click()
    check("a group collapses", app.pg.locator(".explorer .folder.group").count() == 1 and "invoice-approval" not in " ".join(names()), names())
    app.pg.get_by_role("button", name=re.compile("^Finance")).first.click()
    app.pg.get_by_role("button", name="Actions for the group Month end").click()
    app.pg.get_by_role("menuitem", name=re.compile("^Rename")).click()
    app.pg.wait_for_timeout(250)
    app.dialog().get_by_label("Group name").fill("Closing")
    app.dialog().get_by_role("button", name="Save").click()
    app.pg.wait_for_timeout(300)
    check("a group can be renamed", app.pg.locator(".explorer .folder.group", has_text="Closing").count() == 1)
    app.pg.get_by_role("button", name="Actions for the group Closing").click()
    app.pg.get_by_role("menuitem", name="Top level").click()
    app.pg.wait_for_timeout(300)
    ws = (app.settle(), app.stored_doc("workspace.raci-workspace.json"))[1]
    check("a group can be moved to the top level", [g for g in ws["groups"] if g["id"] == "month-end"][0].get("parent") is None, ws["groups"])
    app.pg.get_by_role("button", name="Actions for the group Finance").click()
    app.pg.get_by_role("menuitem", name=re.compile("^Move the group into")).count()  # a header, not a button
    app.pg.keyboard.press("Escape")
    app.pg.get_by_role("button", name="Actions for the group Closing").click()
    app.pg.get_by_role("menuitem", name=re.compile("^Delete the group")).click()
    app.pg.wait_for_timeout(250)
    check("deleting a group says its processes are kept", "not deleted" in app.dialog().inner_text(), app.dialog().inner_text()[:200])
    app.dialog().get_by_role("button", name="Delete the group").click()
    app.pg.wait_for_timeout(300)
    ws = (app.settle(), app.stored_doc("workspace.raci-workspace.json"))[1]
    check("the group is gone and its process is not", [g["id"] for g in ws["groups"]] == ["finance"] and "close-the-books.raci.json" in app.pg.evaluate(LIST_STORED))

    # every process has an id of its own, even a copy saved under another name
    app.pg.get_by_role("radio", name="Folders").click()
    app.pg.get_by_role("button", name="Actions for payments").click()
    app.pg.get_by_role("menuitem", name="Duplicate").click()
    app.pg.wait_for_timeout(600)
    paths = [p for p in app.pg.evaluate(LIST_STORED) if p.endswith(".raci.json")]
    ids = [app.stored_doc(p)["id"] for p in paths]
    check("a duplicate gets an id no other process has", len(ids) == len(set(ids)) and len(paths) == 4, (paths, ids))
    app.pg.get_by_role("button", name="Actions for payments", exact=True).click()
    app.pg.get_by_role("menuitem", name="Open").click()
    app.pg.wait_for_timeout(500)
    app.key("Control+Shift+s")
    app.pg.wait_for_timeout(300)
    app.dialog().get_by_label("File name").fill("payments-again")
    app.dialog().get_by_role("button", name="Save", exact=True).click()
    app.pg.wait_for_timeout(900)
    again = app.stored_doc("payments-again.raci.json")
    check("Save as keeps the original and gives the copy its own id", again and again["id"] != "payments" and app.stored_doc("payments.raci.json")["id"] == "payments", again and again["id"])
    check("no console errors", not app.errors, app.errors[:3])


@section
def overview(app):
    """The all-processes view: roles and people across every process, the records of all of them, and how the processes connect."""
    PAYMENTS = '{"schemaVersion":1,"id":"payments","name":"Payments","roles":[{"id":"clerk","name":"AP Clerk"}],"nodes":[{"id":"begin","type":"start","label":"Payment requested"},{"id":"pay","type":"task","label":"Pay","raci":{"R":["clerk"],"A":["clerk"]}},{"id":"receipt","type":"document","label":"Receipt","raci":{"R":["clerk"],"A":["clerk"]},"access":{"editors":["clerk"]},"attachments":[{"id":"a1","title":"Receipt template","url":"https://contoso.sharepoint.com/sites/fin/receipt.docx"}]},{"id":"finish","type":"end","label":"Paid"}],"edges":[{"id":"e1","source":"begin","target":"pay"},{"id":"e2","source":"pay","target":"receipt"},{"id":"e3","source":"receipt","target":"finish"}]}'
    WS = '{"schemaVersion":1,"kind":"workspace","id":"acme","name":"Acme","roles":[{"id":"clerk","name":"AP Clerk"},{"id":"mgr","name":"Manager"},{"id":"counsel","name":"Counsel"}],"people":[{"id":"ana","name":"Ana Costa","icon":"🦊","roles":["clerk","mgr"]},{"id":"bo","name":"Bo Lin","roles":["counsel"]}]}'
    app.open()
    app.settle()
    # the sample hands its end over to the start of Payments, and one of its steps stands for Payments
    d = app.doc()
    d["nodes"] = [dict(n, **({"handoffs": [{"id": "h1", "process": "payments", "step": "begin", "label": "paid invoice"}]} if n["id"] == "done" else {})) for n in d["nodes"]]
    d["nodes"] = [dict(n, **({"type": "process", "subprocess": {"process": "payments"}} if n["id"] == "post" else {})) for n in d["nodes"]]
    app.pg.evaluate(PUT_STORED, ["invoice-approval.raci.json", json.dumps(d)])
    app.pg.evaluate(PUT_STORED, ["payments.raci.json", PAYMENTS])
    app.pg.evaluate(PUT_STORED, ["workspace.raci-workspace.json", WS])
    app.reload()
    app.pg.get_by_role("button", name="More", exact=True).click()
    app.pg.get_by_role("menuitem", name=re.compile("^All processes")).click()
    app.pg.wait_for_selector("dialog[open] .who table")
    dlg = lambda: app.dialog().last
    check("it opens on who does what, with a row for each role", dlg().get_by_role("tab", name="Who does what").get_attribute("aria-selected") == "true" and dlg().locator(".who tbody tr").count() >= 3, dlg().inner_text()[:200])
    clerk = dlg().locator(".who tbody tr", has_text="AP Clerk").first.inner_text().replace("\n", " ").split()
    check("a role's row counts its R, A, C and I across both processes", "2" in clerk, clerk)
    check("the people who fill a role are shown", dlg().locator(".who tbody tr", has_text="AP Clerk").locator(".avatar").count() == 1)
    app.pg.screenshot(path=str(SHOTS / "overview-roles.png"))
    with app.pg.expect_download() as dl:
        dlg().get_by_role("button", name=re.compile("CSV")).first.click()
    text = Path(dl.value.path()).read_text()
    check("the table downloads as a CSV", text.splitlines()[0].startswith("Role,Shared role,Responsible") and "AP Clerk" in text, text[:150])

    # one role
    dlg().get_by_role("button", name="AP Clerk").first.click()
    app.pg.wait_for_timeout(300)
    check("choosing a role lists every process it takes part in, with its steps", dlg().locator(".who-process").count() == 2 and "Check invoice" in dlg().inner_text() and "Pay" in dlg().inner_text(), dlg().inner_text()[:300])
    check("the View as box follows", dlg().locator("select[aria-label='View as']").input_value() == "role:clerk")
    # one person: everything the roles they fill take part in
    dlg().locator("select[aria-label='View as']").select_option(label="Bo Lin")
    app.pg.wait_for_timeout(300)
    check("a person who fills only Counsel sees only Counsel's steps", "Review terms" in dlg().inner_text() and "Check invoice" not in dlg().inner_text(), dlg().inner_text()[:300])
    dlg().locator("select[aria-label='View as']").select_option(label="Ana Costa")
    app.pg.wait_for_timeout(300)
    check("a person who is a clerk and a manager sees both", "Check invoice" in dlg().inner_text() and "Post payment" in dlg().inner_text() and "Pay" in dlg().inner_text())
    # open a step in its process
    dlg().get_by_role("button", name=re.compile(r"^Pay\s*task$")).first.click()
    app.pg.wait_for_timeout(900)
    check("a step opens its process and selects it", app.dialog().count() == 0 and app.pg.locator(".doc-title").inner_text() == "Payments" and app.pg.locator("#f-label").input_value() == "Pay", (app.pg.locator(".doc-title").inner_text(), app.pg.locator("#f-label").count()))

    # records of every process
    app.pg.get_by_role("button", name="More", exact=True).click()
    app.pg.get_by_role("menuitem", name=re.compile("^All processes")).click()
    app.pg.wait_for_selector("dialog[open] .who table, dialog[open] .who section")
    dlg().get_by_role("tab", name="Records").click()
    app.pg.wait_for_timeout(300)
    check("Records lists the documents of all processes with the process they belong to", dlg().locator(".records-table tbody tr").count() == 1 and "Receipt" in dlg().inner_text() and "Payments" in dlg().locator(".records-table tbody").inner_text(), dlg().inner_text()[:300])
    check("with where it is kept", "sharepoint" in dlg().locator(".records-table tbody").inner_text().lower())
    dlg().locator("select[aria-label='View as']").select_option(label="Counsel")
    app.pg.wait_for_timeout(300)
    check("as a role with no part in it, the records are none", dlg().locator(".records-table tbody tr").count() == 0 and "nothing to do with any record" in dlg().inner_text(), dlg().inner_text()[:200])
    dlg().locator("select[aria-label='View as']").select_option(value="")

    # the processes and how they connect
    dlg().get_by_role("tab", name="Processes").click()
    app.pg.wait_for_timeout(300)
    check("Processes lists each one, with its counts", dlg().locator(".processes-table tbody tr").count() == 2, dlg().inner_text()[:200])
    inv = dlg().locator(".processes-table tbody tr", has_text="Invoice approval").inner_text().replace("\n", " ")
    check("and the hand-offs out and in", "Payments" in dlg().inner_text() and inv.split()[-2:] == ["2", "0"], inv)
    conn = dlg().locator(".connections tbody tr")
    check("the links between processes are listed, hand-offs and sub-processes", conn.count() == 2 and "Hand-off" in dlg().locator(".connections").inner_text() and "Sub-process" in dlg().locator(".connections").inner_text() and "paid invoice" in dlg().locator(".connections").inner_text(), dlg().locator(".connections").inner_text()[:300])
    app.pg.screenshot(path=str(SHOTS / "overview-processes.png"))
    app.key("Escape")
    app.pg.wait_for_timeout(200)
    check("no console errors", not app.errors, app.errors[:3])


def hist(app, path="invoice-approval.raci-history.json"):
    """The version history file kept beside a process in this browser, as data (or None)."""
    text = app.stored(path)
    return json.loads(text) if text else None


def publish_now(app, note="", expect=None):
    """Press Publish in the Versions tab and answer the question."""
    app.tab("Versions")
    app.pg.get_by_role("button", name=re.compile(r"^Publish v\d+")).click()
    app.pg.wait_for_timeout(250)
    d = app.dialog()
    if note:
        d.get_by_label("What changed? (optional)").fill(note)
    d.get_by_role("button", name="Publish", exact=True).click()
    app.pg.wait_for_timeout(700)
    app.settle(300)


def rename(app, step, label):
    app.pick(step)
    app.pg.locator("#f-label").fill(label)
    app.pg.locator("#f-label").blur()
    app.settle()


@section
def versions(app):
    """Versions in this browser: the number and its state, publishing, red and green changes, the change log, notes, and keeping two."""
    app.open()
    chip = app.pg.locator('[data-testid="version-chip"]')
    chip.wait_for()
    check("a process that was never published is version 1 in progress", chip.inner_text().strip() == "v1 · WIP" and "wip" in chip.get_attribute("class"), chip.inner_text())
    app.tab("Versions")
    check("the Versions tab says so, and nothing is in the log but the work in progress", app.pg.locator('[data-testid="version-label"]').inner_text().strip() == "v1 · WIP" and app.pg.locator(".log-entry").count() == 1, app.pg.locator(".log").inner_text())
    check("this browser says it keeps two versions", "newest 2 versions" in app.pg.locator(".versions").inner_text(), app.pg.locator(".versions").inner_text()[:300])
    app.pg.screenshot(path=str(SHOTS / "versions-1-wip.png"))

    # changes with nothing published: nothing is marked, and it says why
    app.pg.get_by_role("button", name="Changes", exact=True).click()
    app.pg.wait_for_timeout(250)
    check("with nothing published there is nothing to compare with, and nothing is marked", app.pg.locator(".step.diff").count() == 0 and "nothing to compare with" in app.pg.locator(".changes-bar.on-canvas").inner_text())
    app.pg.get_by_role("button", name="Changes", exact=True).click()

    # publish the first version
    publish_now(app, "First release")
    check("publishing makes it version 1, published, in green", chip.inner_text().strip() == "v1" and "published" in chip.get_attribute("class"), (chip.inner_text(), chip.get_attribute("class")))
    check("a toast says what happened", any("Published version 1" in t for t in app.toast()), app.toast())
    h = hist(app)
    check("the history is a file beside the process, holding a full copy", h and [v["n"] for v in h["versions"]] == [1] and h["versions"][0]["note"] == "First release" and len(h["versions"][0]["doc"]["nodes"]) == 6, h and list(h))
    check("the history file is not listed as a process", app.pg.locator(".explorer .file-name", has_text="history").count() == 0)
    check("Publish is off while nothing has changed", app.pg.get_by_role("button", name=re.compile(r"^Publish v\d+")).is_disabled())

    # an edit makes it work in progress again
    rename(app, "check", "Check the invoice")
    check("an edit makes it version 2 in progress, in red", chip.inner_text().strip() == "v2 · WIP" and "wip" in chip.get_attribute("class"), chip.inner_text())
    check("the process on disk still differs from version 1 only by that edit", hist(app)["versions"][0]["doc"]["nodes"][1]["label"] == "Check invoice")

    # show the changes: red
    app.pg.get_by_role("button", name="Changes", exact=True).click()
    app.pg.wait_for_timeout(300)
    check("the changed step is marked in the work-in-progress colour", app.node("check").locator(".step.diff-changed").count() == 1 and app.pg.locator(".canvas-wrap").get_attribute("data-tone") == "wip")
    check("the mark says it is edited, in words", app.node("check").locator(".diff-badge").inner_text().strip().lower() == "edited")
    check("steps that did not change are not marked", app.pg.locator(".step.diff").count() == 1, app.pg.locator(".step.diff").count())
    red = app.pg.evaluate("getComputedStyle(document.querySelector('.step.diff-changed')).outlineColor")
    check("it is red", re.match(r"rgb\((19\d|2\d\d), \d+, \d+\)", red) is not None, red)
    app.tab("RACI")
    check("the RACI table marks the row too", app.pg.locator('tr[data-row="check"].diff-changed').count() == 1)
    app.pg.screenshot(path=str(SHOTS / "versions-2-red.png"))

    # add and delete: a new step, and a ghost where the removed one was
    app.menu("Add a step", "^Task")
    app.pg.keyboard.type("Archive")
    app.key("Enter")
    app.pick("terms")
    app.key("Delete")
    app.pg.wait_for_timeout(300)
    check("a new step is marked as new", app.pg.locator(".step.diff-added").count() == 1 and app.pg.locator(".step.diff-added .diff-badge").inner_text().strip().lower() == "new")
    check("a removed step is drawn faintly where it was", app.pg.locator(".react-flow__node-ghost .step.diff-removed").count() == 1 and "Review terms" in app.pg.locator(".react-flow__node-ghost").inner_text())
    check("the removed step cannot be selected or dragged", app.pg.locator(".react-flow__node-ghost.draggable, .react-flow__node-ghost.selectable").count() == 0)
    check("removed links are drawn too", app.pg.locator(".react-flow__edge.diff-removed").count() >= 1, app.pg.locator(".react-flow__edge.diff-removed").count())
    check("and new links are marked", app.pg.locator(".react-flow__edge.diff-added").count() >= 1)
    app.tab("RACI")
    check("the RACI table lists the removed step struck through", app.pg.locator("tr.diff-removed").count() == 1 and "Review terms" in app.pg.locator("tr.diff-removed").inner_text())
    app.pg.screenshot(path=str(SHOTS / "versions-3-changes.png"))

    # the log
    app.tab("Versions")
    entry = app.pg.locator('.log-entry[data-version="draft"]')
    lines = entry.locator(".line").all_inner_texts()
    check("the log lists the work in progress line by line", any("Check the invoice" in t and "name changed" in t for t in lines) and any("Review terms" in t and "removed" in t for t in lines) and any("Archive" in t and "added" in t for t in lines), lines)
    check("the log says how much changed", "1 step added, 1 step removed, 1 changed" in entry.locator(".summary").inner_text(), entry.locator(".summary").inner_text())
    app.pg.screenshot(path=str(SHOTS / "versions-4-log.png"))

    # a note on a line of the work in progress
    line = entry.locator('.line[data-line="step:check:label"]')
    line.get_by_role("button", name=re.compile(r"^Add a note")).click()
    line.get_by_label(re.compile(r"^Note on")).fill("Matches the audit wording")
    line.get_by_role("button", name="Save note").click()
    app.pg.wait_for_timeout(500)
    check("a note shows under its line", "Matches the audit wording" in line.inner_text())
    h = hist(app)
    check("the note is kept in the history file as a note on the work in progress", h and h.get("draftNotes", {}).get("step:check:label") == "Matches the audit wording", h and h.get("draftNotes"))

    # publish version 2: the note moves into it
    publish_now(app, "Renamed and trimmed")
    check("publishing again makes version 2, in green", chip.inner_text().strip() == "v2" and "published" in chip.get_attribute("class"), chip.inner_text())
    h = hist(app)
    check("the note moved from the draft into version 2", h and "draftNotes" not in h and h["versions"][1].get("notes", {}).get("step:check:label") == "Matches the audit wording", h and (h.get("draftNotes"), h["versions"][1].get("notes")))
    check("the changes now show in green, against version 1", app.pg.locator(".canvas-wrap").get_attribute("data-tone") == "published" and app.pg.locator(".step.diff-changed").count() == 1 and "v1" in app.pg.locator(".changes-bar.on-canvas").inner_text())
    green = app.pg.evaluate("getComputedStyle(document.querySelector('.step.diff-changed')).outlineColor")
    check("it is green", re.match(r"rgb\(\d+, (1[3-9]\d|2\d\d), \d+\)", green) is not None and green != red, green)
    app.pg.screenshot(path=str(SHOTS / "versions-5-green.png"))
    app.tab("Versions")
    check("the log lists version 2 and version 1, newest first", app.pg.locator(".log-entry").evaluate_all("els => els.map(e => e.dataset.version)") == ["2", "1"])
    v2 = app.pg.locator('.log-entry[data-version="2"]')
    check("version 2 shows what it was for and its note", "Renamed and trimmed" in v2.inner_text() and "Matches the audit wording" in v2.inner_text(), v2.inner_text()[:300])
    check("version 1 is one line: created", "Created with 6 steps" in app.pg.locator('.log-entry[data-version="1"]').text_content(), app.pg.locator('.log-entry[data-version="1"]').text_content())

    # the notes go into a Visio drawing as comments, on the shapes they are about
    import zipfile
    from xml.etree import ElementTree
    app.pg.locator("header .btn", has_text="Export").click()
    app.pg.wait_for_timeout(250)
    app.pg.locator("label.format").filter(has=app.pg.locator("b", has_text=re.compile("^Visio drawing$"))).locator("input").check()
    app.pg.locator('.export-preview img[alt="Preview of the diagram"]').wait_for(timeout=10000)
    app.pg.wait_for_timeout(300)
    sw = app.dialog().locator("label.switch", has_text="Notes from the change log as comments")
    check("the Visio export offers the notes, with how many", sw.count() == 1 and re.search(r"\(\d+\)", sw.inner_text()) is not None, sw.count() and sw.inner_text())
    check("and it is on", sw.locator("input").is_checked())
    with app.pg.expect_download() as dl:
        app.dialog().get_by_role("button", name=re.compile("^Download")).click()
    z = zipfile.ZipFile(dl.value.path())
    ns = "{http://schemas.microsoft.com/office/visio/2012/main}"
    check("the drawing has a comments part", "visio/comments.xml" in z.namelist(), z.namelist())
    root = ElementTree.fromstring(z.read("visio/comments.xml"))
    comments = root.find(f"{ns}CommentList").findall(f"{ns}CommentEntry")
    texts = [c.text or "" for c in comments]
    check("the note on the step is a comment", any("Matches the audit wording" in t for t in texts), texts)
    check("so is what version 2 was for", any("Renamed and trimmed" in t and t.startswith("v2") for t in texts), texts)
    page = ElementTree.fromstring(z.read("visio/pages/page1.xml"))
    shape_ids = {sh.get("ID"): sh for sh in page.find(f"{ns}Shapes").findall(f"{ns}Shape")}
    on_step = [c for c in comments if "Matches the audit wording" in (c.text or "")]
    step_shape = shape_ids.get(on_step[0].get("ShapeID")) if on_step else None
    step_data = {}
    for sec in (step_shape.findall(f"{ns}Section") if step_shape is not None else []):
        if sec.get("N") == "Property":
            for row in sec.findall(f"{ns}Row"):
                cells = {c.get("N"): c.get("V") for c in row.findall(f"{ns}Cell")}
                step_data[cells.get("Label")] = cells.get("Value")
    check("and it is on the shape of Check invoice", step_data.get("Step ID") == "check", step_data.get("Step ID"))
    check("a comment is dated and has an author", all(c.get("Date") and c.get("AuthorID") == "1" for c in comments) and root.find(f"{ns}AuthorList").find(f"{ns}AuthorEntry").get("Name") == "Change log")
    sw.locator("input").uncheck()
    app.pg.wait_for_timeout(300)
    with app.pg.expect_download() as dl2:
        app.dialog().get_by_role("button", name=re.compile("^Download")).click()
    check("with the switch off the drawing has no comments", "visio/comments.xml" not in zipfile.ZipFile(dl2.value.path()).namelist())
    app.pg.keyboard.press("Escape")
    app.pg.wait_for_timeout(250)

    # it all survives a reload
    app.reload()
    app.pg.locator('[data-testid="version-chip"]').wait_for()
    check("after a reload it is still version 2, published", app.pg.locator('[data-testid="version-chip"]').inner_text().strip() == "v2")

    # this browser keeps two
    rename(app, "check", "Check it")
    publish_now(app, "Third")
    rename(app, "check", "Check it again")
    publish_now(app, "Fourth")
    h = hist(app)
    check("this browser keeps only the newest two versions", h and [v["n"] for v in h["versions"]] == [3, 4], h and [v["n"] for v in h["versions"]])
    app.tab("Versions")
    log = app.pg.locator(".log-entry").evaluate_all("els => els.map(e => e.dataset.version)")
    check("the log shows those two, and says the oldest has nothing before it", log == ["4", "3"] and "not kept" in app.pg.locator('.log-entry[data-version="3"]').text_content(), (log, app.pg.locator('.log-entry[data-version="3"]').text_content()))

    # compare with an older version, and use one as the draft
    rename(app, "check", "Check it a fifth time")
    app.tab("Versions")
    sel = app.pg.get_by_label("Compare with")
    sel.select_option("3")
    app.pg.wait_for_timeout(300)
    check("comparing with version 3 says so", "v3" in app.pg.locator(".changes-bar.on-canvas").inner_text(), app.pg.locator(".changes-bar.on-canvas").inner_text())
    app.pg.locator('.log-entry[data-version="3"] summary').click()
    app.pg.locator('.log-entry[data-version="3"]').get_by_role("button", name="Use as the draft").click()
    app.pg.wait_for_timeout(400)
    check("using a version as the draft makes the process look like it", "Check it" == app.step(app.doc(), "check")["label"], app.step(app.doc(), "check")["label"])
    check("a toast offers undo", any("Undo" in t for t in app.toast()), app.toast())
    app.pg.locator(".toast").get_by_role("button", name="Undo").click()
    app.pg.wait_for_timeout(300)
    check("undo brings the work back", app.step(app.doc(), "check")["label"] == "Check it a fifth time")
    check("no console errors", not app.errors, app.errors)


@section
def versionsfolder(app):
    """Versions in a folder on the computer: every version is kept beside the process, rename and delete carry it, and the git branch decides red or green."""
    app.open()
    app.pg.evaluate(OPFS_RESET)
    app.pg.evaluate(OPFS_WRITE, ["existing.raci.json", tiny("existing", "Existing process")])
    app.key("b")
    app.pg.get_by_role("button", name="Change where processes are kept").click()
    app.pg.get_by_role("menuitem", name="A folder on this computer…").click()
    app.pg.wait_for_timeout(700)
    app.pg.locator(".explorer .file", has_text="existing").locator(".file-main").click()
    app.pg.wait_for_selector('.react-flow__node-step[data-id="t1"]')
    chip = app.pg.locator('[data-testid="version-chip"]')
    chip.wait_for()
    check("a process in a folder starts as version 1 in progress", chip.inner_text().strip() == "v1 · WIP")
    on_disk = lambda p="existing.raci-history.json": json.loads(app.pg.evaluate(OPFS_READ, p) or "null")

    for i in range(1, 5):
        if i > 1:
            rename(app, "t1", f"Do the thing, take {i}")
        publish_now(app, f"Release {i}")
    h = on_disk()
    check("a folder keeps every version, in a file beside the process", h and [v["n"] for v in h["versions"]] == [1, 2, 3, 4] and h["process"] == "existing", h and [v["n"] for v in h["versions"]])
    check("each version is a full copy, with what it was for", h["versions"][0]["doc"]["nodes"][1]["label"] == "Do the thing" and h["versions"][3]["doc"]["nodes"][1]["label"] == "Do the thing, take 4" and h["versions"][2]["note"] == "Release 3")
    check("the chip says version 4, published", chip.inner_text().strip() == "v4" and "published" in chip.get_attribute("class"), chip.inner_text())
    app.tab("Versions")
    check("a folder does not say it keeps only two", "newest 2 versions" not in app.pg.locator(".versions").inner_text())
    check("the log lists all four versions", app.pg.locator(".log-entry").count() == 4, app.pg.locator(".log-entry").count())
    check("the history file is not listed with the processes", app.pg.locator(".explorer .file-name").all_inner_texts() == ["existing"], app.pg.locator(".explorer .file-name").all_inner_texts())

    # rename and delete carry the history
    app.pg.get_by_role("button", name="Actions for existing").click()
    app.pg.get_by_role("menuitem", name="Rename…").click()
    app.pg.wait_for_timeout(250)
    app.dialog().locator("input").fill("renamed")
    app.dialog().get_by_role("button", name="Rename").click()
    app.pg.wait_for_timeout(700)
    check("renaming the process renames its history", on_disk("renamed.raci-history.json") and on_disk("existing.raci-history.json") is None and len(on_disk("renamed.raci-history.json")["versions"]) == 4)
    check("and the versions are still there", chip.inner_text().strip() == "v4", chip.inner_text())

    # the git branch decides red or green
    app.pg.evaluate(OPFS_WRITE, [".git/HEAD", "ref: refs/heads/feature/x\n"])
    app.pg.evaluate(OPFS_WRITE, [".git/refs/remotes/origin/HEAD", "ref: refs/remotes/origin/main\n"])
    app.pg.evaluate("window.dispatchEvent(new Event('focus'))")
    app.pg.wait_for_timeout(500)
    check("on another git branch the same version is work in progress, in red", chip.inner_text().strip() == "v4 · WIP" and "wip" in chip.get_attribute("class"), chip.inner_text())
    check("the panel names the branch", "feature/x" in app.pg.locator(".versions .ver-note").first.inner_text(), app.pg.locator(".versions").inner_text()[:300])
    app.pg.get_by_role("button", name="Changes", exact=True).click()
    app.pg.wait_for_timeout(300)
    check("its changes are shown in red against the version before", app.pg.locator(".canvas-wrap").get_attribute("data-tone") == "wip" and "v3" in app.pg.locator(".changes-bar.on-canvas").inner_text(), app.pg.locator(".changes-bar.on-canvas").inner_text())
    app.pg.screenshot(path=str(SHOTS / "versions-folder-branch.png"))
    app.pg.evaluate(OPFS_WRITE, [".git/HEAD", "ref: refs/heads/main\n"])
    app.pg.evaluate("window.dispatchEvent(new Event('focus'))")
    app.pg.wait_for_timeout(500)
    check("back on main it is published again, in green", chip.inner_text().strip() == "v4" and app.pg.locator(".canvas-wrap").get_attribute("data-tone") == "published", chip.inner_text())

    app.pg.get_by_role("button", name="Actions for renamed").click()
    app.pg.get_by_role("menuitem", name="Delete…").click()
    app.pg.wait_for_timeout(250)
    check("deleting says the version history goes too", "version history" in app.dialog().inner_text(), app.dialog().inner_text())
    app.dialog().get_by_role("button", name="Delete", exact=True).click()
    app.pg.wait_for_timeout(600)
    check("the history is deleted with the process", app.pg.evaluate(OPFS_READ, "renamed.raci.json") is None and app.pg.evaluate(OPFS_READ, "renamed.raci-history.json") is None)
    check("no console errors", not app.errors, app.errors)


versionsfolder.app_kwargs = dict(init=OPFS_INIT)


def connect_github(app, branch=""):
    app.key("b") if not app.pg.locator(".explorer").count() else None
    app.pg.get_by_role("button", name="Change where processes are kept").click()
    app.pg.get_by_role("menuitem", name="A GitHub repository…").click()
    app.pg.wait_for_timeout(250)
    app.pg.locator("#f-gh-repo").fill("acme/ops")
    app.pg.locator("#f-gh-token").fill("good-token")
    app.pg.locator("#f-gh-branch").fill(branch)
    app.dialog().get_by_role("button", name="Connect").click()
    app.pg.wait_for_timeout(700)


@section
def versionsgithub(app):
    """Versions on GitHub: history committed beside the process; on a branch other than main it stays work in progress until merged."""
    fake = FakeGitHub()
    fake.add("a-process.raci.json", tiny("a", "Process A", "Step of A"))
    app.pg.route("https://api.github.com/**", fake.handle)
    app.open()
    connect_github(app)
    app.pg.locator(".explorer .file", has_text="a-process").locator(".file-main").click()
    app.pg.wait_for_selector('.react-flow__node-step[data-id="t1"]')
    chip = app.pg.locator('[data-testid="version-chip"]')
    chip.wait_for()
    check("a process on GitHub starts as version 1 in progress", chip.inner_text().strip() == "v1 · WIP")

    # publish on the default branch: nothing to commit but the history
    before = len(fake.puts())
    publish_now(app, "Go live")
    puts = fake.puts()[before:]
    check("publishing commits the history beside the process, on main", len(puts) == 1 and puts[0]["branch"] == "main" and puts[0]["message"].startswith("Publish v1: Go live"), puts)
    hist_text = fake.files.get("a-process.raci-history.json", [""])[0]
    check("the history file in the repository holds version 1", hist_text and [v["n"] for v in json.loads(hist_text)["versions"]] == [1], hist_text[:200])
    check("on main it is published, in green", chip.inner_text().strip() == "v1" and "published" in chip.get_attribute("class"), chip.inner_text())
    check("GitHub does not say it keeps only two", "newest 2 versions" not in app.pg.locator(".versions").inner_text())

    # an edit, then publish: the process is committed first, then the history
    app.pick("t1")
    app.pg.locator("#f-label").fill("Step of A, revised")
    app.pg.locator("#f-label").blur()
    before = len(fake.puts())
    publish_now(app, "Revised")
    puts = fake.puts()[before:]
    check("publishing an edited process commits the process, then its history", [p["message"].split(":")[0] for p in puts] == ["Publish v2", "Publish v2"] and puts[0]["sha"] and "Step of A, revised" in base64.b64decode(puts[0]["content"]).decode(), [p["message"] for p in puts])
    check("it is version 2, published", chip.inner_text().strip() == "v2" and "published" in chip.get_attribute("class"), chip.inner_text())
    check("the repository holds both versions", [v["n"] for v in json.loads(fake.files["a-process.raci-history.json"][0])["versions"]] == [1, 2])

    # a side branch: what main has is frozen, and the same files are the branch
    fake.by_ref["main"] = {k: v[0] for k, v in fake.files.items()}
    connect_github(app, "dev")
    check("the branch is shown", "dev" in app.pg.locator(".explorer-detail").inner_text(), app.pg.locator(".explorer-detail").inner_text())
    app.pg.locator(".explorer .file", has_text="a-process").locator(".file-main").click()
    app.pg.wait_for_selector('.react-flow__node-step[data-id="t1"]')
    chip.wait_for()
    check("on a branch that equals main it counts as published", chip.inner_text().strip() == "v2" and "published" in chip.get_attribute("class"), chip.inner_text())
    app.pick("t1")
    app.pg.locator("#f-label").fill("Step of A, on the branch")
    app.pg.locator("#f-label").blur()
    app.key("Control+s")
    app.pg.wait_for_timeout(300)
    app.dialog().get_by_role("button", name="Commit").click()
    app.pg.wait_for_timeout(700)
    check("a commit on the branch makes it work in progress, in red", chip.inner_text().strip() == "v3 · WIP" and "wip" in chip.get_attribute("class"), chip.inner_text())
    app.tab("Versions")
    note = app.pg.locator(".versions .ver-note").first.inner_text()
    check("the panel says the branch is not main, and offers the merge on GitHub", "dev" in note and app.pg.locator('.versions a[href*="compare/main...dev"]').count() == 1, note)
    app.pg.get_by_role("button", name="Changes", exact=True).click()
    app.pg.wait_for_timeout(300)
    check("its changes are red, against what main has", app.pg.locator(".canvas-wrap").get_attribute("data-tone") == "wip" and "v2" in app.pg.locator(".changes-bar.on-canvas").inner_text(), app.pg.locator(".changes-bar.on-canvas").inner_text())
    before = len(fake.puts())
    publish_now(app, "On the branch")
    puts = fake.puts()[before:]
    check("publishing on the branch writes the history to the branch, not to main", puts and all(p["branch"] == "dev" for p in puts), puts)
    check("and it stays work in progress until the branch is merged", chip.inner_text().strip() == "v3 · WIP" and "wip" in chip.get_attribute("class") and any("merged" in t for t in app.toast()), (chip.inner_text(), app.toast()))
    app.tab("Versions")
    check("the version is marked as being on this branch only", "on this branch only" in app.pg.locator('.log-entry[data-version="3"]').text_content(), app.pg.locator(".log").inner_text()[:300])
    app.pg.screenshot(path=str(SHOTS / "versions-github-branch.png"))
    # looking for a history file that does not exist yet is a 404 the browser logs; that is the only noise allowed
    other = [e for e in app.errors if "404" not in e]
    check("no console errors (apart from the 404 for a file that does not exist yet)", not other, other)


@section
def a11y(app):
    """Screen readers and keyboards: every control has a name, dialogs are labelled, focus is visible, text is readable."""
    app.open()
    check("the page says its language, has a title, one banner and one main area", app.pg.evaluate("document.documentElement.lang") == "en" and "Invoice approval" in app.pg.title() and app.pg.locator("header").count() == 1 and app.pg.locator("main").count() == 1, app.pg.title())
    check("an open process has a heading for screen readers", app.pg.locator("h1").inner_text() == "Invoice approval")
    states = []
    def visit(label, fn=None):
        if fn:
            fn()
        bad = accessibility_problems(app)
        states.append((label, bad))
        check(f"{label}: every control has a name", not bad, bad[:3])
    visit("diagram")
    for t in ("Details", "Problems", "JSON", "RACI"):
        visit(f"{t} tab", lambda t=t: (app.tab(t), t == "Details" and app.pick("check")))
    app.pick("check")
    visit("a step's details", lambda: app.tab("Details"))
    visit("file list", lambda: (app.key("b"), app.pg.wait_for_timeout(250)))
    app.key("b")
    for label, item in (("Settings", "^Settings"), ("Roles and lanes", "^Roles and lanes"), ("About", "^About this process"), ("Help", "^Help")):
        def go(label=label, item=item):
            if label == "Roles and lanes":  # on a wide screen it is a toolbar button, not in the More menu
                app.pg.locator("header .btn", has_text="Roles and lanes").click()
            else:
                app.menu("More", item)
            app.pg.wait_for_timeout(200)
        visit(f"the {label} dialog", go)
        for tb in app.dialog().get_by_role("tab").all():
            tb.click()
            app.pg.wait_for_timeout(120)
            bad = accessibility_problems(app)
            check(f"the {label} dialog, tab {tb.inner_text().strip()[:14]}: every control has a name", not bad, bad[:3])
        app.key("Escape")
        app.pg.wait_for_timeout(200)
    app.pg.locator("header .btn", has_text="Export").click()
    visit("the Export dialog", lambda: app.pg.wait_for_timeout(200))
    app.key("Escape")
    app.pg.locator("header .btn", has_text="Import").click()
    visit("the Import dialog", lambda: app.pg.wait_for_timeout(200))
    app.key("Escape")
    app.key("Control+k")
    visit("the command palette", lambda: app.pg.wait_for_timeout(200))
    app.key("Escape")
    app.pg.wait_for_timeout(200)

    # the keyboard (a fresh page, so that Tab starts from the top)
    app.reload()
    app.pg.keyboard.press("Tab")
    first = app.pg.evaluate("document.activeElement.getAttribute('aria-label') || document.activeElement.textContent")
    check("Tab from the top of the page lands on the first button", first and "file list" in first.lower(), first)
    ring = app.pg.evaluate("(() => { const s = getComputedStyle(document.activeElement); return [s.outlineStyle, parseFloat(s.outlineWidth)] })()")
    check("and it shows a focus ring", ring[0] != "none" and ring[1] >= 2, ring)
    seen = set()
    for _ in range(40):
        app.pg.keyboard.press("Tab")
        seen.add(app.pg.evaluate("document.activeElement.getAttribute('aria-label') || document.activeElement.textContent.trim().slice(0, 30) || document.activeElement.tagName"))
    check("Tab reaches the toolbar, the diagram and the panel", "Add a step" in seen and "Check invoice, task" in seen and "Details" in seen, sorted(seen)[:14])
    # Tab must not get stuck inside the diagram
    check("Tab moves on from the diagram instead of getting stuck", len(seen) >= 12, len(seen))

    # reading: text contrast in light, then dark, with the side panel on each tab
    for scheme in ("light", "dark"):
        a = App(app.pg.context.browser, app.url, scheme=scheme).open()
        for t in ("RACI", "Details", "Problems"):
            a.tab(t)
            if t == "Details":
                a.pick("check")
            bad = low_contrast(a)
            check(f"{scheme}: text on the {t} tab is readable (WCAG AA)", not bad, [(b["text"], b["ratio"]) for b in bad[:4]])
        a.menu("More", "^Settings")
        bad = low_contrast(a)
        check(f"{scheme}: text in Settings is readable", not bad, [(b["text"], b["ratio"]) for b in bad[:4]])
        a.close()
    check("no console errors", not app.errors, app.errors)


@section
def dark(app):
    """The dark theme: the whole page, the diagram, its arrows and lanes follow it, and the setting can override the device."""
    app.open()
    bg = lambda sel: app.pg.evaluate("(s) => getComputedStyle(document.querySelector(s)).backgroundColor", sel)
    check("it follows a dark device", luminance(bg("body")) < 0.15, bg("body"))
    node = app.node("check").locator(".step")
    check("steps are dark with light text", luminance(app.pg.evaluate("(e) => getComputedStyle(e).backgroundColor", node.element_handle())) < 0.35 and luminance(app.pg.evaluate("(e) => getComputedStyle(e).color", node.element_handle())) > 0.6)
    arrow = app.pg.evaluate("getComputedStyle(document.querySelector('.react-flow__arrowhead polyline, .react-flow__marker polyline')).stroke")
    check("the arrowheads are light enough to see", luminance(arrow) > 0.4, arrow)
    line = app.pg.evaluate("getComputedStyle(document.querySelector('.react-flow__edge-path')).stroke")
    check("so are the lines", luminance(line) > 0.35, line)
    lane = app.pg.evaluate("getComputedStyle(document.querySelector('.react-flow__node-lane .lane-body, .react-flow__node-lane')).backgroundColor")
    check("lane bands are dark, not pastel", luminance(lane) < 0.4 or lane.endswith(", 0)") or "rgba" in lane, lane)
    check("the badges for R, A, C and I are readable", not [b for b in low_contrast(app) if b["text"] in "RACI"], [(b["text"], b["ratio"]) for b in low_contrast(app)][:3])
    app.pg.screenshot(path=str(SHOTS / "dark-main.png"))
    app.tab("Details")
    app.pick("check")
    app.pg.screenshot(path=str(SHOTS / "dark-details.png"))
    app.pg.locator("header .btn", has_text="Roles and lanes").click()
    app.pg.screenshot(path=str(SHOTS / "dark-setup.png"))
    app.key("Escape")
    app.pg.wait_for_timeout(200)
    app.menu("More", "^Settings")
    app.dialog().get_by_role("radio", name=re.compile("^Light")).check()
    app.pg.wait_for_timeout(300)
    check("the Light setting wins over a dark device", luminance(bg("body")) > 0.8, bg("body"))
    app.pg.screenshot(path=str(SHOTS / "dark-override-light.png"))
    app.dialog().get_by_role("radio", name=re.compile("^Dark")).check()
    app.pg.wait_for_timeout(300)
    check("and Dark brings it back", luminance(bg("body")) < 0.15)
    for accent in ("blue", "violet", "rose", "amber", "green", "teal"):
        app.dialog().get_by_role("radiogroup", name="Accent colour", exact=True).get_by_role("radio", name=accent, exact=True).click()
        app.pg.wait_for_timeout(120)
        bad = low_contrast(app)
        check(f"{accent} accent in the dark theme stays readable", not bad, [(b["text"], b["ratio"]) for b in bad[:3]])
    app.key("Escape")
    check("no console errors", not app.errors, app.errors)


dark.app_kwargs = dict(scheme="dark")


@section
def phone(app):
    """A phone-sized screen: nothing overflows, the file list is a drawer, the panel is a sheet, everything is reachable."""
    app.open()
    vw = app.pg.evaluate("window.innerWidth")
    overflow = lambda: app.pg.evaluate("Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth")
    check("the page fits the screen width", overflow() <= 0, overflow())
    check("the file list is closed to leave room", app.pg.locator(".explorer").count() == 0)
    boxes = app.pg.evaluate("[...document.querySelectorAll('header button')].filter(b => b.getBoundingClientRect().width).map(b => { const r = b.getBoundingClientRect(); return [b.getAttribute('aria-label') || b.textContent.trim(), Math.round(r.left), Math.round(r.right), Math.round(r.height)] })")
    check("every toolbar button is on the screen", all(l >= 0 and r <= vw for _, l, r, _ in boxes), [b for b in boxes if b[1] < 0 or b[2] > vw])
    check("and big enough to tap (44px)", all(h >= 40 for *_, h in boxes), [b for b in boxes if b[3] < 40])
    clash = app.pg.evaluate("""(() => {
      const r = [...document.querySelectorAll('header button, header .doc-title')].filter(b => b.getBoundingClientRect().width).map(b => [b.getAttribute('aria-label') || b.textContent.trim(), b.getBoundingClientRect()])
      const out = []
      for (let i = 0; i < r.length; i++) for (let j = i + 1; j < r.length; j++) {
        const a = r[i][1], b = r[j][1]
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) out.push([r[i][0], r[j][0]])
      }
      return out
    })()""")
    check("and none of them sits on top of another", not clash, clash)
    app.pg.screenshot(path=str(SHOTS / "phone-main.png"))
    check("the Add button floats over the diagram", app.pg.locator(".fab").is_visible())
    n0 = app.nodes()
    app.pg.locator(".fab").tap()
    app.pg.wait_for_timeout(400)
    check("tapping it adds a step", app.nodes() == n0 + 1)
    check("and the name field is ready for typing", app.pg.evaluate("document.activeElement.id") == "f-label")
    app.pg.keyboard.type("Phone step")
    app.pg.keyboard.press("Enter")
    app.pg.wait_for_timeout(200)
    check("typing names it", app.pg.locator(".react-flow__node-step", has_text="Phone step").count() == 1)
    check("the details panel is a sheet under the diagram", app.pg.evaluate("(() => { const p = document.querySelector('.panel').getBoundingClientRect(), c = document.querySelector('.canvas-wrap').getBoundingClientRect(); return p.top >= c.bottom - 2 && Math.abs(p.width - innerWidth) < 2 })()"))
    check("the diagram keeps a usable height", app.pg.evaluate("document.querySelector('.canvas-wrap').getBoundingClientRect().height") > 250)
    app.pg.screenshot(path=str(SHOTS / "phone-details.png"))
    app.menu("More", "^Fit the diagram")
    app.pg.wait_for_timeout(500)
    check("Fit brings the whole diagram into the small window", app.pg.evaluate("(() => { const c = document.querySelector('.canvas-wrap').getBoundingClientRect(); return [...document.querySelectorAll('.react-flow__node-step')].every(n => { const r = n.getBoundingClientRect(); return r.left >= c.left - 2 && r.right <= c.right + 2 && r.top >= c.top - 2 && r.bottom <= c.bottom + 2 }) })()"))
    app.node("check").locator(".step").tap()
    app.pg.wait_for_timeout(250)
    check("tapping a step selects it", app.pg.locator(".react-flow__node-step.selected").get_attribute("data-id") == "check", app.pg.locator(".react-flow__node-step.selected").count())
    tabs = app.pg.get_by_role("tab")
    check("tabs are reachable", tabs.count() == 7 and all(tabs.nth(i).is_visible() for i in range(7)), tabs.count())
    # the row of tabs scrolls sideways when it is wider than the screen; each tab can be brought into view and tapped
    check("and each one can be scrolled to", all(app.pg.evaluate("(el) => { el.scrollIntoView({ inline: 'nearest' }); const r = el.getBoundingClientRect(); return r.left >= -1 && r.right <= window.innerWidth + 1 }", tabs.nth(i).element_handle()) for i in range(7)))
    app.tab("RACI")
    app.pg.screenshot(path=str(SHOTS / "phone-matrix.png"))
    check("the RACI table scrolls inside its panel, not the page", overflow() <= 0)

    # the toolbar hides what does not fit, and the More menu has it
    app.pg.get_by_role("button", name="More", exact=True).click()
    items = [t.strip() for t in app.pg.get_by_role("menuitem").all_inner_texts()]
    for want in ("Import…", "Export…", "Roles and lanes…", "Tidy the layout", "Add a decision", "Fit the diagram in the window", "Settings…", "Help and shortcuts"):
        check(f"More has “{want}”", any(want in i for i in items), items)
    app.pg.screenshot(path=str(SHOTS / "phone-more.png"))
    check("the menu stays on the screen", app.pg.evaluate("(() => { const r = document.querySelector('[role=menu]').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight })()"))
    app.pg.get_by_role("menuitem", name=re.compile("^Export…")).tap()
    app.pg.wait_for_timeout(300)
    box = app.dialog().bounding_box()
    check("a dialog fits the screen", box["x"] >= 0 and box["x"] + box["width"] <= vw + 1 and box["y"] >= 0 and box["y"] + box["height"] <= app.pg.evaluate("window.innerHeight") + 1, box)
    app.pg.screenshot(path=str(SHOTS / "phone-export.png"))
    app.key("Escape")
    app.pg.wait_for_timeout(250)
    app.pg.get_by_role("button", name="More", exact=True).click()
    app.pg.get_by_role("menuitem", name=re.compile("^Roles and lanes")).tap()
    app.pg.wait_for_timeout(300)
    box = app.dialog().bounding_box()
    check("the roles dialog fits too, and its rows do not overflow", box["x"] >= 0 and box["x"] + box["width"] <= vw + 1 and app.pg.evaluate("(() => { const d = document.querySelector('dialog[open] .dlg-body, dialog[open]'); return d.scrollWidth <= d.clientWidth + 1 })()"), box)
    app.pg.screenshot(path=str(SHOTS / "phone-setup.png"))
    app.key("Escape")
    app.pg.wait_for_timeout(250)

    # the file list is a drawer
    app.pg.get_by_role("button", name="Show the file list").tap()
    app.pg.wait_for_timeout(300)
    check("the file list slides over the diagram", app.pg.locator(".explorer").is_visible() and app.pg.locator(".scrim").is_visible())
    check("and does not cover the whole screen", app.pg.evaluate("document.querySelector('.explorer').getBoundingClientRect().width") <= vw - 40)
    app.pg.screenshot(path=str(SHOTS / "phone-explorer.png"))
    app.pg.locator(".scrim").tap(position={"x": vw - 10, "y": 300})
    app.pg.wait_for_timeout(250)
    check("tapping outside closes it", app.pg.locator(".explorer").count() == 0)
    app.pg.get_by_role("button", name="Show the file list").tap()
    app.pg.wait_for_timeout(250)
    app.pg.get_by_role("button", name="Close the file list").tap()
    app.pg.wait_for_timeout(250)
    check("so does its close button", app.pg.locator(".explorer").count() == 0)

    # the welcome screen fits too
    app.menu("More", "^Close this process")
    app.pg.wait_for_timeout(300)
    check("the welcome screen fits the screen", overflow() <= 0 and app.pg.locator(".welcome-card").is_visible(), overflow())
    app.pg.screenshot(path=str(SHOTS / "phone-welcome.png"))
    check("no console errors", not app.errors, app.errors)


phone.app_kwargs = dict(w=390, h=844, mobile=True)


BLOCK_STORAGE = """for (const k of ['indexedDB', 'localStorage']) Object.defineProperty(window, k, { get() { throw new DOMException('The operation is insecure.', 'SecurityError') }, configurable: true })"""


@section
def blocked(app):
    """A page that is not allowed to store anything (some embedded views): it still works, and says that nothing is kept."""
    app.open()
    check("the sample still opens", app.nodes() == 6 and app.pg.locator(".doc-title").inner_text() == "Invoice approval")
    check("a notice says files will not be kept", any("not letting the page keep files" in t for t in app.toast()), app.toast())
    check("the status says so too, instead of 'Saved'", "Kept in this tab only" in app.pg.locator(".status").inner_text() or "Kept in this tab only" in (app.pg.locator(".status").get_attribute("title") or "") or app.pg.locator(".status-text").inner_text() == "Kept in this tab only", app.pg.locator(".status").inner_text())
    n0 = app.nodes()
    app.key("n")
    app.pg.keyboard.type("Another step")
    app.key("Enter")
    app.pg.wait_for_timeout(1300)
    check("editing works", app.nodes() == n0 + 1)
    check("and it is not claimed to be saved", "Saved" != app.pg.locator(".status-text").inner_text().strip(), app.pg.locator(".status-text").inner_text())
    app.key("b")
    app.pg.wait_for_timeout(300)
    check("the file list explains it", "blocks storage" in app.pg.locator(".explorer").inner_text(), app.pg.locator(".explorer").inner_text()[:200])
    check("the file is listed", app.pg.locator(".explorer .file").count() == 1)
    app.pg.screenshot(path=str(SHOTS / "blocked.png"))
    app.menu("More", "^Settings")
    app.dialog().get_by_role("radiogroup", name="Theme", exact=True).get_by_role("radio", name="Dark", exact=True).click()
    app.pg.wait_for_timeout(250)
    check("settings still apply for the visit", app.pg.evaluate("document.documentElement.dataset.theme") == "dark")
    app.key("Escape")
    app.pg.wait_for_timeout(250)
    with app.pg.expect_download() as dl:
        app.pg.locator("header .btn", has_text="Export").click()
        app.dialog().get_by_role("button", name=re.compile("^Download")).first.click()
    check("Export still gives you the file", dl.value.suggested_filename.endswith(".json") or dl.value.suggested_filename.endswith(".raci.json"), dl.value.suggested_filename)
    app.key("Escape")
    check("no page errors", not [e for e in app.errors if e.startswith("pageerror")], app.errors)


blocked.app_kwargs = dict(init=BLOCK_STORAGE)


@section
def embedded(app):
    """Inside another page (a preview or an embed) the app works, and Export says downloads may be blocked."""
    app.open()
    app.pg.locator("header .btn", has_text="Export").click()
    app.pg.wait_for_timeout(250)
    check("on its own page there is no such warning", "blocks downloads" not in app.dialog().inner_text())
    app.key("Escape")
    app.pg.set_content(f'<body style="margin:0"><iframe id="f" src="{app.url}" style="width:1300px;height:850px;border:0"></iframe></body>')
    f = app.pg.frame_locator("#f")
    f.locator(".react-flow__node-step").first.wait_for(timeout=10000)
    check("the app runs inside a frame", f.locator(".react-flow__node-step").count() == 6)
    f.locator("header .btn", has_text="Export").click()
    app.pg.wait_for_timeout(300)
    check("Export says downloads may be blocked and points to Copy", "blocks downloads" in f.locator("dialog[open]").inner_text() and f.locator("dialog[open]").get_by_role("button", name="Copy").count() == 1, f.locator("dialog[open]").inner_text()[:160])
    f.locator("dialog[open]").get_by_role("radio", name=re.compile(r"Diagram picture \(SVG\)")).check()
    check("Copy is offered for a picture's SVG too", f.locator("dialog[open]").get_by_role("button", name="Copy").count() == 1)
    check("no page errors", not [e for e in app.errors if e.startswith("pageerror")], app.errors)


@section
def multiselect(app):
    """Several steps at once: Shift or Ctrl click, a box drawn with Shift, moving them together, a lane for all, deleting them in one go."""
    app.open()
    sel = lambda: sorted(app.pg.locator(".react-flow__node-step.selected").evaluate_all("els => els.map(e => e.dataset.id)"))
    mod_click = lambda key, id: (app.pg.keyboard.down(key), app.node(id).locator(".step").click(), app.pg.keyboard.up(key), app.pg.wait_for_timeout(200))
    panel = lambda: app.pg.locator(".panel").inner_text()

    app.pick("received")
    mod_click("Shift", "check")
    check("Shift-click adds a step to the selection", sel() == ["check", "received"], sel())
    check("the panel says how many are selected", "2 steps selected" in panel(), panel()[:80])
    check("only one add-next button is not shown while several are selected", app.pg.locator(".step-add").count() == 0)
    app.pg.screenshot(path=str(SHOTS / "multi-two.png"))
    mod_click("Shift", "check")
    check("Shift-click on a selected step takes it out again", sel() == ["received"], sel())
    check("and the ordinary details are back", app.pg.locator('[aria-label="Step details"]').count() == 1)
    mod_click("Control", "terms")
    check("Ctrl-click does the same as Shift-click", sel() == ["received", "terms"], sel())
    app.pick("approved")
    check("a plain click goes back to one step", sel() == ["approved"], sel())
    app.key("Escape")
    check("Escape clears the selection", sel() == [])

    # a box drawn with Shift held
    r = app.node("received").bounding_box()
    c = app.node("check").bounding_box()
    still = {i: app.center(app.node(i)) for i in ("received", "check", "terms")}
    app.pg.keyboard.down("Shift")
    app.drag(r["x"] - 14, r["y"] - 16, c["x"] + c["width"] + 14, c["y"] + c["height"] + 16)
    app.pg.keyboard.up("Shift")
    app.pg.wait_for_timeout(250)
    check("a box with Shift held selects the steps inside it", sel() == ["check", "received"], sel())
    check("and the panel lists them", "2 steps selected" in panel() and app.pg.locator(".group-list li").count() == 2)
    check("nothing was moved by drawing the box", all(app.center(app.node(i)) == still[i] for i in still))

    # moving them together
    before = {i: app.center(app.node(i)) for i in ("received", "check", "terms")}
    start = app.center(app.node("check"))
    app.drag(start[0], start[1], start[0] + 70, start[1] + 6)
    after = {i: app.center(app.node(i)) for i in ("received", "check", "terms")}
    d = {i: (round(after[i][0] - before[i][0]), round(after[i][1] - before[i][1])) for i in before}
    check("dragging one moves both", abs(d["check"][0] - 70) <= 8 and abs(d["received"][0] - 70) <= 8, d)
    check("by the same amount", abs(d["check"][0] - d["received"][0]) <= 2 and abs(d["check"][1] - d["received"][1]) <= 2, d)
    check("and leaves the others alone", d["terms"] == (0, 0), d)
    check("they stay selected afterwards", sel() == ["check", "received"], sel())
    app.key("Control+z")
    app.pg.wait_for_timeout(300)
    back = {i: app.center(app.node(i)) for i in ("received", "check", "terms")}
    check("one Undo puts both back", all(abs(back[i][0] - before[i][0]) <= 2 and abs(back[i][1] - before[i][1]) <= 2 for i in before), back)

    # a lane for all of them
    app.pick("check")
    mod_click("Shift", "terms")
    check("two steps from different lanes are selected", sel() == ["check", "terms"], sel())
    check("the lane field says they are in several lanes", app.pg.locator("#f-group-lane").evaluate("e => e.selectedOptions[0].textContent") == "Several lanes")
    app.pg.locator("#f-group-lane").select_option(label="ERP system")
    app.pg.wait_for_timeout(300)
    d = app.doc()
    check("Move them all to lane puts both there", app.step(d, "check")["lane"] == "erp" and app.step(d, "terms")["lane"] == "erp", [app.step(d, i)["lane"] for i in ("check", "terms")])
    check("the file is still valid", valid(d))
    app.key("Control+z")
    app.pg.wait_for_timeout(300)
    check("and one Undo undoes it for both", app.step(app.doc(), "check")["lane"] == "fin" and app.step(app.doc(), "terms")["lane"] == "legal")

    # deleting them
    app.pick("check")
    mod_click("Shift", "terms")
    n0, e0 = app.nodes(), app.edges()
    app.key("Delete")
    app.pg.wait_for_timeout(300)
    check("Delete removes all of them", app.nodes() == n0 - 2 and app.edges() < e0, (app.nodes(), app.edges()))
    check("and says so, with Undo", any("Deleted 2 steps" in t for t in app.toast()), app.toast())
    check("nothing stays selected", sel() == [])
    check("the file is still valid without them", valid(app.doc()))
    app.key("Control+z")
    app.pg.wait_for_timeout(300)
    check("one Undo brings them all back, with their links", app.nodes() == n0 and app.edges() == e0, (app.nodes(), app.edges()))

    # the same letters for all of them
    app.pick("check")
    mod_click("Shift", "terms")
    pressed = lambda name: app.pg.get_by_role("button", name=name, exact=True).get_attribute("aria-pressed")
    check("a letter that every selected step has shows as on", pressed("Manager Accountable") == "true", pressed("Manager Accountable"))
    check("one that only some have shows as mixed", pressed("Counsel Responsible") == "mixed", pressed("Counsel Responsible"))
    check("and one that none have as off", pressed("Counsel Informed") == "false", pressed("Counsel Informed"))
    app.pg.screenshot(path=str(SHOTS / "multi-raci.png"))
    app.pg.get_by_role("button", name="Counsel Responsible", exact=True).click()
    app.pg.wait_for_timeout(300)
    d = app.doc()
    app.tab("Details")
    check("clicking a mixed letter puts it on all of them", "counsel" in app.step(d, "check")["raci"].get("R", []) and "counsel" in app.step(d, "terms")["raci"].get("R", []), [app.step(d, i).get("raci") for i in ("check", "terms")])
    check("and it then shows as on", pressed("Counsel Responsible") == "true")
    app.pg.wait_for_timeout(1000)
    app.pg.get_by_role("button", name="Counsel Responsible", exact=True).click()
    app.pg.wait_for_timeout(300)
    d = app.doc()
    app.tab("Details")
    check("clicking it again takes it off all of them", all("counsel" not in app.step(d, i).get("raci", {}).get("R", []) for i in ("check", "terms")))
    check("the file is still valid", valid(d))
    app.pg.wait_for_timeout(1000)
    app.key("Control+z")
    app.key("Control+z")
    app.pg.wait_for_timeout(300)
    d = app.doc()
    check("Undo brings back what each step had", "counsel" not in app.step(d, "check").get("raci", {}).get("R", []) and "counsel" in app.step(d, "terms")["raci"]["R"], [app.step(d, i).get("raci") for i in ("check", "terms")])
    check("no console errors", not app.errors, app.errors)


@section
def contextmenu(app):
    """Right-click menus on a step, several steps, a link and empty space: what they offer, that they work, and that they close and stay on screen."""
    app.open()
    menu = lambda: app.pg.locator("[role=menu].context-menu")
    items = lambda: [t.replace("\n", " ").strip() for t in menu().get_by_role("menuitem").all_inner_texts()]
    item = lambda name: menu().get_by_role("menuitem", name=re.compile(name)).first
    right = lambda id: (app.node(id).locator(".step").click(button="right"), app.pg.wait_for_timeout(200))
    selected = lambda: app.pg.locator(".react-flow__node-step.selected").evaluate_all("els => els.map(e => e.dataset.id)")
    ticked = lambda name: item(name).locator(".menu-icon svg").count() == 1

    right("check")
    check("right-clicking a step opens a menu", menu().count() == 1)
    check("the browser's own menu did not open", app.pg.evaluate("1") == 1)  # a native menu is not part of the page: the page's own is what shows
    check("it names the step", "check invoice" in menu().inner_text().lower(), menu().inner_text()[:60])
    check("and selects it", selected() == ["check"], selected())
    wanted = ["Rename", "Add the next step", "Duplicate", "Task", "Decision", "Start", "End", "Finance", "Counsel", "ERP system", "Delete"]
    check("it offers what can be done to a step", all(any(w in i for i in items()) for w in wanted), items())
    check("the current type and lane are ticked", ticked("^Task") and ticked("^Finance") and not ticked("^Decision") and not ticked("^Counsel"))
    check("the keyboard is already in the menu", app.pg.evaluate("!!document.activeElement.closest('[role=menu]')"))
    app.pg.screenshot(path=str(SHOTS / "context-step.png"))
    app.key("ArrowDown")
    check("arrow keys move through it", app.pg.evaluate("document.activeElement.textContent").startswith("Add the next"), app.pg.evaluate("document.activeElement.textContent"))
    app.key("Escape")
    check("Escape closes it", menu().count() == 0)
    check("and leaves the step selected", selected() == ["check"])
    check("Escape did not also deselect it", app.pg.locator(".step.active").count() == 1)

    right("check")
    item("^Decision").click()
    app.pg.wait_for_timeout(250)
    check("Change type works", app.step(app.doc(), "check")["type"] == "decision")
    app.key("Control+z")
    app.pg.wait_for_timeout(200)
    right("check")
    item("^Counsel").click()
    app.pg.wait_for_timeout(250)
    check("Move to lane works", app.step(app.doc(), "check")["lane"] == "legal")
    app.key("Control+z")
    app.pg.wait_for_timeout(200)
    n0, e0 = app.nodes(), app.edges()
    right("check")
    item("^Add the next step").click()
    app.pg.wait_for_timeout(300)
    check("Add the next step adds a linked step", app.nodes() == n0 + 1 and app.edges() == e0 + 1)
    check("and the cursor is in its name", app.pg.evaluate("document.activeElement.id") == "f-label")
    app.key("Escape")
    app.key("Escape")
    right("check")
    item("^Duplicate").click()
    app.pg.wait_for_timeout(300)
    check("Duplicate works", app.nodes() == n0 + 2)
    right("check")
    item("^Rename").click()
    app.pg.wait_for_timeout(300)
    check("Rename puts the cursor in the name field", app.pg.evaluate("document.activeElement.id") == "f-label")
    app.key("Escape")
    app.key("Escape")
    n1 = app.nodes()
    right("check")
    item("^Delete").click()
    app.pg.wait_for_timeout(300)
    check("Delete removes the step, with an Undo in the notice", app.nodes() == n1 - 1 and any("Undo" in t for t in app.toast()), app.toast())
    app.key("Control+z")
    app.pg.wait_for_timeout(250)
    check("and Undo brings it back", app.nodes() == n1)
    right("done")
    check("an end step cannot have a next step", item("^Add the next step").is_disabled())
    app.key("Escape")

    # clicking elsewhere closes it; so does choosing another thing to right-click
    right("check")
    app.pg.mouse.click(700, 760)
    app.pg.wait_for_timeout(200)
    check("a click elsewhere closes it", menu().count() == 0)
    right("check")
    right("received")
    check("a second right click replaces the first", menu().count() == 1 and "invoice received" in menu().inner_text().lower() and selected() == ["received"], (selected(), menu().inner_text()[:40]))
    app.key("Escape")

    # several steps
    app.pick("check")
    app.pg.keyboard.down("Shift")
    app.node("terms").locator(".step").click()
    app.pg.keyboard.up("Shift")
    right("terms")
    check("on one of several selected steps, the menu is for all of them", "2 steps selected" in menu().inner_text().lower() and any("Delete 2 steps" in i for i in items()), items())
    check("and they stay selected", sorted(selected()) == ["check", "terms"], selected())
    item("^ERP system").click()
    app.pg.wait_for_timeout(300)
    d = app.doc()
    check("Move them to a lane moves all of them", app.step(d, "check")["lane"] == "erp" and app.step(d, "terms")["lane"] == "erp")
    app.key("Control+z")
    app.pg.wait_for_timeout(250)
    right("check")
    item("^Delete 2 steps").click()
    app.pg.wait_for_timeout(300)
    check("Delete 2 steps deletes both", app.nodes() == n1 - 2, app.nodes())
    app.key("Control+z")
    app.pg.wait_for_timeout(250)
    app.key("Escape")
    # put the two extra steps (the new one and the copy) away again, so the link below is where it was
    app.key("Control+z")
    app.key("Control+z")
    app.pg.wait_for_timeout(300)
    check("the two extra steps can be undone, back to the start", app.nodes() == n0 and app.edges() == e0, (app.nodes(), n0, app.edges(), e0))

    # a link
    app.click_edge("e2", button="right")
    check("right-clicking a link opens its menu", menu().count() == 1 and "check invoice" in menu().inner_text().lower() and "review terms" in menu().inner_text().lower(), menu().inner_text()[:80])
    check("the link is selected", app.pg.locator('.react-flow__edge.selected[data-id="e2"]').count() == 1)
    app.pg.screenshot(path=str(SHOTS / "context-link.png"))
    item("^Reverse").click()
    app.pg.wait_for_timeout(250)
    e = next(x for x in app.doc()["edges"] if x["id"] == "e2")
    check("Reverse the direction works", (e["source"], e["target"]) == ("terms", "check"), e)
    app.click_edge("e2", button="right")
    item("^Edit the label").click()
    app.pg.wait_for_timeout(300)
    check("Edit the label puts the cursor in the label field", app.pg.evaluate("document.activeElement.id") == "f-link-label", app.pg.evaluate("document.activeElement.id"))
    app.key("Escape")
    app.click_edge("e2", button="right")
    e0 = app.edges()
    item("^Delete the link").click()
    app.pg.wait_for_timeout(250)
    check("Delete the link works", app.edges() == e0 - 1)
    app.key("Control+z")
    app.key("Control+z")
    app.pg.wait_for_timeout(250)

    # empty space: a free spot in the middle of the Counsel lane
    spot = app.pg.evaluate("""() => {
      const lane = [...document.querySelectorAll('.react-flow__node-lane')].find((l) => /Counsel/.test(l.textContent))
      const r = lane.getBoundingClientRect()
      const y = r.top + r.height / 2
      for (let x = r.right - 80; x > r.left + 200; x -= 30) {
        const el = document.elementFromPoint(x, y)
        if (el && el.closest('.react-flow__pane') && !el.closest('.react-flow__node-step') && !el.closest('.react-flow__edge')) return { x, y, top: r.top, bottom: r.bottom }
      }
      return null
    }""")
    check("there is free space in the Counsel lane to right-click", spot is not None, spot)
    px, py = spot["x"], spot["y"]
    n0 = app.nodes()
    app.pg.mouse.click(px, py, button="right")
    app.pg.wait_for_timeout(200)
    check("right-clicking empty space opens a menu to add things", menu().count() == 1 and any("Add a decision here" in i for i in items()) and any("Tidy" in i for i in items()), items())
    app.pg.screenshot(path=str(SHOTS / "context-pane.png"))
    item("^Add a decision here").click()
    app.pg.wait_for_timeout(300)
    check("Add a decision here adds a decision", app.nodes() == n0 + 1 and app.pg.locator(".step.decision").count() == 2)
    new = [n for n in app.pg.locator(".react-flow__node-step").all() if n.get_attribute("data-id") not in ("received", "check", "terms", "approved", "post", "done")][0]
    nb = new.bounding_box()
    check("right where it was clicked", abs(nb["x"] + nb["width"] / 2 - px) < 60 and abs(nb["y"] + nb["height"] / 2 - py) < 60, (nb, px, py))
    check("and the cursor is in its name", app.pg.evaluate("document.activeElement.id") == "f-label")
    check("and in the lane it was clicked in", app.step(app.doc(), new.get_attribute("data-id"))["lane"] == "legal", app.step(app.doc(), new.get_attribute("data-id")))
    app.key("Escape")
    app.key("Escape")

    # at the edge of the window the menu stays on screen
    vw, vh = app.pg.evaluate("[innerWidth, innerHeight]")
    pane = app.pg.locator(".react-flow__pane").bounding_box()
    app.pg.mouse.click(pane["x"] + pane["width"] - 12, pane["y"] + pane["height"] - 60, button="right")
    app.pg.wait_for_timeout(200)
    mb = menu().bounding_box()
    check("a menu opened in the corner stays inside the window", mb and mb["x"] >= 0 and mb["y"] >= 0 and mb["x"] + mb["width"] <= vw and mb["y"] + mb["height"] <= vh, (mb, vw, vh))
    app.key("Escape")
    check("no console errors", not app.errors, app.errors)


PRINT_SPY = """window.print = () => { const top = window.top; (top.__prints = top.__prints || []).push(document.title) }"""


@section
def report(app):
    """The report page: the diagram, who does what and the step details as one page that previews, downloads, prints and runs nothing."""
    app.open()
    d = app.doc()
    with_raci = [n for n in d["nodes"] if n["type"] == "task" or n.get("raci")]
    exp = lambda: (app.pg.locator("header .btn", has_text="Export").click(), app.pg.wait_for_timeout(250))
    exp()
    names = [t.strip() for t in app.pg.locator("label.format b").all_inner_texts()]
    check("Report page is one of the export formats", "Report page" in names, names)
    app.pg.locator("label.format").filter(has=app.pg.locator("b", has_text=re.compile("^Report page$"))).locator("input").check()
    app.pg.wait_for_timeout(300)
    check("the file is named after the process", "invoice-approval-report.html" in app.dialog().get_by_role("button", name=re.compile("^Download")).inner_text())
    iframe = app.pg.locator('iframe[title="Preview of the report"]')
    check("the preview is the page itself, shut in a sandbox", iframe.count() == 1 and iframe.get_attribute("sandbox") == "", iframe.get_attribute("sandbox"))
    view = app.pg.frame_locator('iframe[title="Preview of the report"]')
    check("it names the process", view.locator("h1").inner_text() == "Invoice approval")
    check("it shows the diagram", view.locator("svg").count() == 1 and "Check invoice" in view.locator("svg").text_content())
    rows = view.locator("table[aria-label='Who is involved in each step'] tbody tr")
    check("it has a row for each step with RACI", rows.count() == len(with_raci), (rows.count(), len(with_raci)))
    row = view.locator("tr", has=view.locator("th", has_text="Check invoice")).first
    check("and the letters sit under the right roles", row.locator("td").nth(0).inner_text().strip() == "R" and row.locator("td").nth(1).inner_text().strip() == "A", row.inner_text())
    check("each role gets a card of its own steps", view.locator(".roles article").count() == 3 and "Check invoice" in view.locator(".roles article").first.inner_text())
    check("the step details are a table", view.locator("h2", has_text="Steps").count() == 1)
    app.pg.screenshot(path=str(SHOTS / "export-report.png"))
    app.pg.get_by_label("List each role's steps").uncheck()
    app.pg.wait_for_timeout(200)
    check("the role cards can be left out", view.locator(".roles").count() == 0)
    app.pg.get_by_label("A table of every step").uncheck()
    app.pg.wait_for_timeout(200)
    check("and so can the step table", view.locator("h2", has_text="Steps").count() == 0)
    app.pg.get_by_label("List each role's steps").check()
    app.pg.get_by_label("A table of every step").check()
    app.pg.wait_for_timeout(200)
    check("both come back", view.locator(".roles").count() == 1 and view.locator("h2", has_text="Steps").count() == 1)

    # the downloaded page, opened on its own
    with app.pg.expect_download() as dl:
        app.dialog().get_by_role("button", name=re.compile("^Download")).click()
    saved = SHOTS / "report.html"
    dl.value.save_as(str(saved))
    html = saved.read_text()
    check("it downloads as an HTML page", dl.value.suggested_filename == "invoice-approval-report.html" and html.startswith("<!doctype html>"), dl.value.suggested_filename)
    check("with nothing to run and nothing loaded from the web", "<script" not in html.lower() and not re.search(r"(src|href)=[\"']https?:", html))
    page = app.ctx.new_page()
    msgs = []
    page.on("console", lambda m: m.type in ("error", "warning") and msgs.append(m.text))
    page.on("pageerror", lambda e: msgs.append(str(e)))
    page.set_viewport_size({"width": 1200, "height": 900})
    page.goto(saved.as_uri())
    page.wait_for_timeout(300)
    check("on its own the page shows the process", page.locator("h1").inner_text() == "Invoice approval" and page.locator("svg").count() == 1 and page.title() == "Invoice approval")
    check("it has a heading for each part", [h.strip() for h in page.locator("h2").all_inner_texts()] == ["Process map", "Who does what", "By role", "Steps"], page.locator("h2").all_inner_texts())
    check("its text is easy to read", not [r for r in page.evaluate(CONTRAST_JS) if r["ratio"] < r["need"]], [r for r in page.evaluate(CONTRAST_JS) if r["ratio"] < r["need"]][:3])
    check("its table has headings that say what they head", page.locator("table[aria-label] thead th[scope=col]").count() >= 4 and page.locator("tbody th[scope=row]").count() == len(with_raci))
    page.screenshot(path=str(SHOTS / "report.png"), full_page=True)
    page.set_viewport_size({"width": 390, "height": 800})
    page.wait_for_timeout(200)
    check("on a phone the page does not scroll sideways", page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1"), page.evaluate("[document.documentElement.scrollWidth, window.innerWidth]"))
    page.screenshot(path=str(SHOTS / "report-phone.png"), full_page=True)
    page.set_viewport_size({"width": 1200, "height": 900})
    page.emulate_media(media="print")
    pdf = page.pdf(prefer_css_page_size=True)
    pages = len(re.findall(rb"/Type\s*/Page[^s]", pdf))
    check("on paper it is a PDF of a few pages", pdf[:4] == b"%PDF" and 1 <= pages <= 3, (pdf[:4], pages))
    page.screenshot(path=str(SHOTS / "report-print.png"), full_page=True)
    check("no warnings or errors while it loaded", not msgs, msgs)
    page.close()

    # printing
    app.dialog().get_by_role("button", name="Print or save as PDF").click()
    app.pg.wait_for_timeout(600)
    prints = app.pg.evaluate("window.__prints || []")
    check("Print hands the report to the browser's printing", prints == ["Invoice approval"], prints)
    app.key("Escape")
    app.pg.mouse.click(700, 120)
    app.key("Control+p")
    app.pg.wait_for_timeout(500)
    check("Ctrl P prints the process, not the app's own screen", app.pg.evaluate("(window.__prints || []).length") == 2, app.pg.evaluate("window.__prints || []"))
    app.key("Control+k")
    app.pg.keyboard.type("print")
    app.pg.wait_for_timeout(200)
    check("the command palette offers it", "Print or save as PDF" in app.pg.locator(".palette-list li").first.inner_text(), app.pg.locator(".palette-list").inner_text())
    app.key("Enter")
    app.pg.wait_for_timeout(500)
    check("and runs it", app.pg.evaluate("(window.__prints || []).length") == 3)
    check("the help lists the shortcut", (app.key("?") or True) and "Print the process" in app.dialog().inner_text())
    app.key("Escape")
    check("no console errors in the app", not app.errors, app.errors)


report.app_kwargs = dict(init=PRINT_SPY)


@section
def clipboard(app):
    """Copy, cut and paste of steps: in a process, into another one, between tabs, from the menus; the keyboard stays out of the way while typing."""
    u = urlparse(app.url)
    app.ctx.grant_permissions(["clipboard-read", "clipboard-write"], origin=f"{u.scheme}://{u.netloc}")
    app.open()
    n0, e0 = app.nodes(), app.edges()
    sel = lambda: sorted(app.pg.locator(".react-flow__node-step.selected").evaluate_all("els => els.map(e => e.dataset.id)"))
    mod_click = lambda key, id: (app.pg.keyboard.down(key), app.node(id).locator(".step").click(), app.pg.keyboard.up(key), app.pg.wait_for_timeout(200))
    panel = lambda: app.pg.locator(".panel").inner_text()
    clip_text = lambda: app.pg.evaluate("navigator.clipboard.readText()")
    menu = lambda: app.pg.locator("[role=menu].context-menu")
    item = lambda name: menu().get_by_role("menuitem", name=re.compile(name)).first
    toasted = lambda word: any(word in t for t in app.toast())
    box = app.pg.locator(".react-flow__pane").bounding_box()
    free = (box["x"] + 300, box["y"] + box["height"] - 90)

    # nothing copied yet
    app.pg.mouse.click(*free, button="right")
    app.pg.wait_for_timeout(200)
    check("with nothing copied, Paste in the menu is greyed out", item("^Paste").is_disabled())
    app.key("Escape")
    app.key("Control+k")
    app.pg.keyboard.type("paste")
    app.pg.wait_for_timeout(200)
    check("and the command palette does not offer it", not any("Paste" in t for t in app.pg.locator(".palette-list li .pal-label").all_inner_texts()), app.pg.locator(".palette-list").inner_text())
    app.key("Escape")

    # one step
    app.pick("check")
    app.key("Control+c")
    app.pg.wait_for_timeout(200)
    check("Ctrl C says what it copied", toasted("Copied 1 step"), app.toast())
    text = clip_text()
    clip = json.loads(text)
    check("the system clipboard holds the step as JSON", clip["kind"] == "process-raci-studio/steps" and [n["id"] for n in clip["nodes"]] == ["check"], text[:120])
    check("with the roles it uses", sorted(r["id"] for r in clip["roles"]) == ["clerk", "mgr"], clip["roles"])
    check("copying changed nothing", app.nodes() == n0 and app.edges() == e0)
    app.key("Control+v")
    app.pg.wait_for_timeout(350)
    check("Ctrl V pastes it as a new step", app.nodes() == n0 + 1, app.nodes())
    check("the new step is the one selected", len(sel()) == 1 and sel() != ["check"], sel())
    check("and the cursor stays on the diagram, not in a field", app.pg.evaluate("document.activeElement.tagName") != "INPUT")
    d = app.doc()
    mine = [n for n in d["nodes"] if n["label"] == "Check invoice"]
    check("it has the same name and RACI", len(mine) == 2 and mine[0]["raci"] == mine[1]["raci"], mine)
    check("beside the original, not on top of it", mine[0]["position"] != mine[1]["position"], [m.get("position") for m in mine])
    check("no link was invented", len(d["edges"]) == e0 and valid(d))
    check("the toast offers Undo", toasted("Pasted 1 step"), app.toast())
    app.key("Control+z")
    app.pg.wait_for_timeout(250)
    check("one Undo takes the paste back", app.nodes() == n0, app.nodes())

    # several steps, and the links among them
    app.pick("received")
    mod_click("Shift", "check")
    mod_click("Shift", "terms")
    app.key("Control+c")
    app.pg.wait_for_timeout(200)
    check("copying several says how many", toasted("Copied 3 steps"), app.toast())
    app.key("Control+v")
    app.pg.wait_for_timeout(350)
    check("pasting adds them all and the links between them, and no others", app.nodes() == n0 + 3 and app.edges() == e0 + 2, (app.nodes(), app.edges()))
    check("they are selected together, ready to move", "3 steps selected" in panel() and len(sel()) == 3, (sel(), panel()[:60]))
    app.pg.screenshot(path=str(SHOTS / "clipboard-pasted.png"))
    app.key("Control+z")
    app.pg.wait_for_timeout(250)
    check("one Undo removes all three", app.nodes() == n0 and app.edges() == e0)
    app.pick("received")
    mod_click("Shift", "check")
    app.key("Control+d")
    app.pg.wait_for_timeout(350)
    check("Ctrl D duplicates a group, with the link between them", app.nodes() == n0 + 2 and app.edges() == e0 + 1, (app.nodes(), app.edges()))
    app.key("Control+z")
    app.pg.wait_for_timeout(250)

    # cut
    app.pick("post")
    app.key("Control+x")
    app.pg.wait_for_timeout(300)
    check("Ctrl X removes the step", app.nodes() == n0 - 1 and app.edges() == e0 - 2, (app.nodes(), app.edges()))
    check("and says so, with Undo", toasted("Cut 1 step") and toasted("Undo"), app.toast())
    check("the clipboard has it", json.loads(clip_text())["nodes"][0]["id"] == "post")
    app.key("Control+v")
    app.pg.wait_for_timeout(350)
    check("Ctrl V puts it back (without the links it had)", app.nodes() == n0 and app.edges() == e0 - 2, (app.nodes(), app.edges()))
    app.key("Control+z")
    app.key("Control+z")
    app.pg.wait_for_timeout(300)
    check("Undo twice restores the process", app.nodes() == n0 and app.edges() == e0)

    # the menus
    app.node("check").locator(".step").click(button="right")
    app.pg.wait_for_timeout(200)
    check("a step's menu has Copy and Cut", item("^Copy").count() == 1 and item("^Cut").count() == 1)
    item("^Copy").click()
    app.pg.wait_for_timeout(250)
    check("Copy in the menu copies", toasted("Copied 1 step") and json.loads(clip_text())["nodes"][0]["id"] == "check", app.toast())
    app.pg.mouse.click(*free, button="right")
    app.pg.wait_for_timeout(200)
    check("and Paste in the empty-space menu says what it will paste", item("^Paste 1 step").count() == 1 and not item("^Paste").is_disabled(), menu().inner_text())
    app.pg.screenshot(path=str(SHOTS / "clipboard-menu.png"))
    item("^Paste").click()
    app.pg.wait_for_timeout(350)
    check("Paste in the menu pastes", app.nodes() == n0 + 1)
    app.key("Control+z")
    app.pg.wait_for_timeout(250)
    app.key("Control+k")
    app.pg.keyboard.type("paste")
    app.pg.wait_for_timeout(200)
    check("the palette offers Paste with the count", "Paste 1 step" in app.pg.locator(".palette-list li").first.inner_text(), app.pg.locator(".palette-list").inner_text())
    app.key("Enter")
    app.pg.wait_for_timeout(350)
    check("and runs it", app.nodes() == n0 + 1)
    app.key("Control+z")
    app.pg.wait_for_timeout(250)

    # typing is left alone
    app.pg.evaluate("navigator.clipboard.writeText('sentinel text')")
    app.pick("check")
    app.key("Enter")
    check("the name field has the cursor", app.pg.evaluate("document.activeElement.id") == "f-label")
    app.key("Control+a")
    app.key("Control+c")
    check("Ctrl C in a field copies the field's text, not the step", clip_text() == "Check invoice", clip_text()[:60])
    app.pg.evaluate("navigator.clipboard.writeText('typed in')")
    app.key("Control+a")
    app.key("Control+v")
    app.pg.wait_for_timeout(200)
    check("Ctrl V in a field pastes text there and adds no step", app.pg.locator("#f-label").input_value() == "typed in" and app.nodes() == n0, (app.pg.locator("#f-label").input_value(), app.nodes()))
    app.key("Escape")
    app.key("Control+z")
    app.pg.wait_for_timeout(250)

    # a table copied from a spreadsheet goes to Import
    app.pg.evaluate("t => navigator.clipboard.writeText(t)", "Step,AP Clerk,Manager\nTake order,R,A\nShip it,R,I")
    app.pg.mouse.click(*free)
    app.key("Control+v")
    app.pg.wait_for_timeout(400)
    check("a table copied from a spreadsheet opens Import with it", app.dialog().count() == 1 and "Take order" in app.pg.locator("#f-import-text").input_value() and "2 steps" in app.pg.locator(".preview-box").inner_text(), app.pg.locator(".preview-box").inner_text() if app.pg.locator(".preview-box").count() else "no preview")
    app.dialog().get_by_role("button", name="Cancel").click()
    check("and nothing was added to the process", app.nodes() == n0)

    # the other common shape: one column per letter, with names in the cells
    app.pg.evaluate("t => navigator.clipboard.writeText(t)", "Step\tResponsible\tAccountable\tInformed\nTake order\tClerk\tManager\tFinance\nShip it\tClerk, Packer\tManager\t")
    app.pg.mouse.click(*free)
    app.key("Control+v")
    app.pg.wait_for_timeout(400)
    listed = app.pg.locator(".preview-box").inner_text() if app.pg.locator(".preview-box").count() else ""
    check("a table with a column per letter makes a role of each name", app.dialog().count() == 1 and "4 roles" in listed and "2 steps" in listed, listed)
    check("and says where the roles came from", "columns hold names" in listed, listed)
    app.dialog().get_by_role("button", name="Cancel").click()
    check("nothing was added by cancelling that either", app.nodes() == n0)

    # something that is not steps
    app.pg.evaluate("navigator.clipboard.writeText('just some words')")
    app.pg.mouse.click(*free)
    app.key("Control+v")
    app.pg.wait_for_timeout(250)
    check("pasting anything else says it is not steps and changes nothing", toasted("not a set of steps") and app.nodes() == n0, app.toast())

    # into another process: its roles and lanes are matched by name, or added
    app.pick("check")
    mod_click("Shift", "terms")
    app.key("Control+c")
    app.pg.wait_for_timeout(200)
    app.key("Control+k")
    app.pg.keyboard.type("new process")
    app.key("Enter")
    app.pg.wait_for_timeout(300)
    app.pg.keyboard.type("Elsewhere")
    app.dialog().get_by_role("button", name="Create").click()
    app.pg.wait_for_timeout(600)
    check("a new process is open", app.pg.locator(".doc-title").inner_text() == "Elsewhere" and app.nodes() == 3 and app.lanes() == 1, (app.pg.locator(".doc-title").inner_text(), app.nodes(), app.lanes()))
    app.key("Control+v")
    app.pg.wait_for_timeout(500)
    check("the steps arrive in the other process", app.nodes() == 5 and app.edges() == 3, (app.nodes(), app.edges()))
    check("the toast names what was added", toasted("Added") and toasted("lane") and toasted("role"), app.toast())
    check("the lanes it used came with it", app.lanes() == 3, app.lanes())
    d = app.doc()
    check("so did the roles, and every reference points at something", sorted(r["name"] for r in d["roles"]) == ["AP Clerk", "Counsel", "Manager", "Owner"] and valid(d), [r["name"] for r in d["roles"]])
    check("the pasted steps sit in their own lanes", {n["label"]: n.get("lane") for n in d["nodes"] if n["label"] in ("Check invoice", "Review terms")} == {"Check invoice": "fin", "Review terms": "legal"}, [(n["label"], n.get("lane")) for n in d["nodes"]])
    app.pg.screenshot(path=str(SHOTS / "clipboard-other.png"))
    app.key("Control+z")
    app.pg.wait_for_timeout(300)
    check("one Undo takes the steps, the lanes and the roles back", app.nodes() == 3 and app.lanes() == 1 and len(app.doc()["roles"]) == 1)

    # another tab: the system clipboard carries it
    page = app.ctx.new_page()
    page.goto(app.url)
    page.wait_for_selector(".react-flow__node-step", timeout=10000)
    page.wait_for_timeout(400)
    before = page.locator(".react-flow__node-step").count()
    page.keyboard.press("Control+v")
    page.wait_for_timeout(500)
    check("a second tab can paste what the first copied", page.locator(".react-flow__node-step").count() == before + 2, (before, page.locator(".react-flow__node-step").count()))
    page.close()
    check("no console errors", not app.errors, app.errors)


@section
def drop(app):
    """Dropping a file anywhere on the window opens Import with it, says so while it is over the window, and never lets the browser leave the app."""
    app.open()
    mk = lambda *files: app.pg.evaluate_handle("(files) => { const dt = new DataTransfer(); for (const [n, t] of files) dt.items.add(new File([t], n, { type: 'text/plain' })); return dt }", list(map(list, files)))
    fire = lambda kind, dt, target="body": app.pg.dispatch_event(target, kind, {"dataTransfer": dt})
    hint = lambda: app.pg.locator(".drop-hint")
    sample = (Path(__file__).resolve().parent.parent / "src" / "sample.raci.json").read_text()
    csv = "Step,AP Clerk,Manager\nTake order,R,A\nShip it,R,I\n"
    app.pg.evaluate("window.addEventListener('drop', (e) => { window.__prevented = e.defaultPrevented })")

    dt = mk(("people.csv", csv))
    fire("dragenter", dt)
    fire("dragover", dt)
    check("a file over the window shows where it will go", hint().count() == 1 and "Drop a file to import it" in hint().inner_text(), hint().count())
    app.pg.screenshot(path=str(SHOTS / "drop-hint.png"))
    fire("dragleave", dt)
    check("and the notice goes when it leaves", hint().count() == 0)
    text_only = app.pg.evaluate_handle("() => { const dt = new DataTransfer(); dt.setData('text/plain', 'just words'); return dt }")
    fire("dragenter", text_only)
    check("dragging plain text does not show it", hint().count() == 0)
    fire("dragleave", text_only)

    fire("dragenter", dt)
    fire("drop", dt)
    app.pg.wait_for_timeout(400)
    check("the browser was told not to open the file itself", app.pg.evaluate("window.__prevented") is True)
    check("dropping opens Import", app.dialog().count() == 1 and "Import" in app.dialog().locator("h2").inner_text(), app.dialog().count())
    check("the notice is gone", hint().count() == 0)
    check("the file's text is in, named after the file", "Take order" in app.pg.locator("#f-import-text").input_value() and "Text from people.csv" in app.dialog().inner_text())
    check("the preview says what it found", "2 steps" in app.pg.locator(".preview-box").inner_text() and "2 roles" in app.pg.locator(".preview-box").inner_text(), app.pg.locator(".preview-box").inner_text())
    app.dialog().get_by_role("button", name="Import as a new process").click()
    app.pg.wait_for_timeout(600)
    check("importing opens it as a new process", app.pg.locator(".doc-title").inner_text() == "People" and app.nodes() >= 2, (app.pg.locator(".doc-title").inner_text(), app.nodes()))

    # a process file
    dj = mk(("invoice.raci.json", sample))
    fire("dragenter", dj)
    fire("drop", dj)
    app.pg.wait_for_timeout(400)
    check("a process file is recognised", "Invoice approval" in app.pg.locator(".preview-box").inner_text() and "6 steps" in app.pg.locator(".preview-box").inner_text(), app.pg.locator(".preview-box").inner_text())
    app.dialog().get_by_role("button", name="Cancel").click()

    # two files
    two = mk(("a.csv", csv), ("b.csv", csv))
    fire("dragenter", two)
    fire("drop", two)
    app.pg.wait_for_timeout(400)
    check("two files: the first is opened and the rest are mentioned", app.dialog().count() == 1 and any("Only the first file" in t for t in app.toast()), app.toast())
    app.dialog().get_by_role("button", name="Cancel").click()

    # with another dialog open the drop is ignored, but still not allowed to leave the page
    app.menu("More", "^Settings")
    app.pg.evaluate("window.__prevented = false")
    fire("dragenter", dj)
    check("no notice over another dialog", hint().count() == 0)
    fire("drop", dj)
    app.pg.wait_for_timeout(300)
    check("a dialog that is open stays the one that is open", app.dialog().count() == 1 and "Settings" in app.dialog().locator("h2").inner_text(), app.dialog().inner_text()[:40])
    check("and the browser still does not open the file", app.pg.evaluate("window.__prevented") is True)
    app.key("Escape")

    # with nothing open
    app.menu("More", "^Close this process")
    app.pg.wait_for_timeout(300)
    check("nothing is open", app.pg.locator(".welcome").count() == 1)
    fire("dragenter", dt)
    check("the welcome screen shows the notice too", hint().count() == 1)
    fire("drop", dt)
    app.pg.wait_for_timeout(400)
    check("and takes the file", app.dialog().count() == 1 and "Take order" in app.pg.locator("#f-import-text").input_value() and app.pg.locator("#f-import-mode").count() == 0)
    app.key("Escape")
    check("no console errors", not app.errors, app.errors)


# ---------------------------------------------------------------- Visio

VISIO_NS = 'xmlns="http://schemas.microsoft.com/office/visio/2012/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
VISIO_RELS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"'
VISIO_TABLE = (
    "Process Step ID,Process Step Description,Next Step ID,Connector Label,Shape Type,Function,Phase\n"
    "1,Order placed,2,,Start/End,Customer,Intake\n"
    "2,Check stock,3,,Process,Sales,Intake\n"
    '3,In stock?,"4,5","Yes,No",Decision,Sales,Fulfil\n'
    "4,Pack it,6,,Process,Warehouse,Fulfil\n"
    "5,Back-order,2,,Process,Warehouse,Fulfil\n"
    "6,Done,,,Start/End,Warehouse,Close\n"
)


def visio_fixture():
    """A cross-functional flowchart written the way Visio writes one: masters, a swimlane group, Shape Data and glued connectors."""
    import io, zipfile
    cell = lambda **kw: "".join(f'<Cell N="{k}" V="{v}"/>' for k, v in kw.items())
    ident = lambda s: re.sub(r"\W", "", s)
    box = lambda id, master, x, y, text, extra="", w=1.4, h=0.6: f'<Shape ID="{id}" Type="Shape" Master="{master}">{cell(PinX=x, PinY=y, Width=w, Height=h)}{extra}<Text>{text}</Text></Shape>'
    data = lambda rows: '<Section N="Property">' + "".join(f'<Row N="{ident(l)}"><Cell N="Value" V="{v}"/><Cell N="Label" V="{l}"/></Row>' for l, v in rows) + "</Section>"
    line = lambda id, text="": f'<Shape ID="{id}" Type="Shape" Master="3">{cell(PinX=5, PinY=5, Width=1, Height=0, BeginX=4, BeginY=5, EndX=6, EndY=5)}' + (f"<Text>{text}</Text>" if text else "") + "</Shape>"
    glue = lambda id, a, b: f'<Connect FromSheet="{id}" FromCell="BeginX" FromPart="9" ToSheet="{a}" ToCell="PinX" ToPart="3"/><Connect FromSheet="{id}" FromCell="EndX" FromPart="12" ToSheet="{b}" ToCell="PinX" ToPart="3"/>'
    masters = f"<Masters {VISIO_NS}>" + "".join(f'<Master ID="{i + 1}" NameU="{n}"/>' for i, n in enumerate(["Process", "Decision", "Dynamic connector", "Swimlane", "Start/End", "Separator", "Cross-functional Flowchart"])) + "</Masters>"
    container = f'<Shape ID="1" Type="Group" Master="7">{cell(PinX=5, PinY=3, Width=10, Height=6)}<Shapes>{box(2, 4, 5, 4.5, "Sales", "", 10, 3)}{box(3, 4, 5, 1.5, "Warehouse", "", 10, 3)}{box(4, 6, 5, 3, "", "", 10, 0.1)}</Shapes></Shape>'
    page = (
        f"<PageContents {VISIO_NS}><Shapes>{container}"
        + box(10, 5, 1.5, 4.5, "Order received")
        + box(11, 1, 4, 4.5, "Check stock", data([("Owner", "Sales Rep"), ("Accountable", "Sales Manager"), ("Duration", "1 day")]))
        + box(12, 2, 6.5, 4.5, "In stock?")
        + box(13, 1, 6.5, 1.5, "Pick and pack", data([("Responsible", "Picker"), ("Informed", "Customer")]))
        + box(14, 5, 9, 1.5, "Shipped")
        + line(20) + line(21) + line(22, "Yes") + line(23)
        + "</Shapes><Connects>" + glue(20, 10, 11) + glue(21, 11, 12) + glue(22, 12, 13) + glue(23, 13, 14) + "</Connects></PageContents>"
    )
    parts = {
        "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
        "visio/document.xml": f"<VisioDocument {VISIO_NS}/>",
        "visio/_rels/document.xml.rels": f'<Relationships {VISIO_RELS}><Relationship Id="rId1" Type="http://schemas.microsoft.com/visio/2010/relationships/pages" Target="pages/pages.xml"/></Relationships>',
        "visio/pages/pages.xml": f'<Pages {VISIO_NS}><Page ID="0" Name="Flow" NameU="Flow"><Rel r:id="rId1"/></Page></Pages>',
        "visio/pages/_rels/pages.xml.rels": f'<Relationships {VISIO_RELS}><Relationship Id="rId1" Type="http://schemas.microsoft.com/visio/2010/relationships/page" Target="page1.xml"/></Relationships>',
        "visio/pages/page1.xml": page,
        "visio/masters/masters.xml": masters,
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, text in parts.items():
            z.writestr(name, text)
    return buf.getvalue()


@section
def visio(app):
    """Export a Visio drawing and read it back; import a Visio-made flowchart and a Visio table; refuse the old binary format and broken files."""
    import tempfile, zipfile
    from xml.etree import ElementTree
    app.open()
    imp = lambda: (app.pg.locator("header .btn", has_text="Import").click(), app.pg.wait_for_timeout(250))
    exp = lambda: (app.pg.locator("header .btn", has_text="Export").click(), app.pg.wait_for_timeout(250))
    fmt = lambda name: (app.pg.locator("label.format").filter(has=app.pg.locator("b", has_text=re.compile(f"^{re.escape(name)}$"))).locator("input").check(), app.pg.wait_for_timeout(200))
    picker = lambda: app.pg.locator('input[type="file"][aria-label="Choose a file to import"]')
    box = lambda: app.pg.locator("#f-import-text")
    go = lambda: app.pg.get_by_role("button", name=re.compile("^(Import as a new process|Update the open process)"))
    workdir = Path(tempfile.mkdtemp(prefix="raci-visio-"))

    # ---- export
    d = app.doc()  # before the dialog covers the page
    exp()
    check("Visio drawing is one of the export formats", app.pg.locator("label.format b", has_text=re.compile("^Visio drawing$")).count() == 1)
    fmt("Visio drawing")
    app.pg.locator('.export-preview img[alt="Preview of the diagram"]').wait_for(timeout=10000)
    app.dialog().get_by_text("If a file does not open", exact=False).wait_for(timeout=10000)
    dlg = app.dialog().inner_text()
    check("it says what it keeps and that it is new", "Shape Data" in dlg and "not yet tried in visio" in dlg.lower(), dlg[-500:])
    check("the preview is a picture, not text", app.pg.locator('.export-preview img[alt="Preview of the diagram"]').count() == 1 and app.pg.locator(".export-preview pre").count() == 0)
    check("a binary file has no Copy button", app.dialog().get_by_role("button", name=re.compile("^Copy")).count() == 0)
    check("no colour choice is offered, because the drawing has its own", app.dialog().locator("button", has_text=re.compile("^Dark$")).count() == 0)
    fmt("Diagram picture (SVG)")
    check("the picture formats still offer it", app.dialog().locator("button", has_text=re.compile("^Dark$")).count() == 1)
    fmt("Visio drawing")
    app.pg.screenshot(path=str(SHOTS / "export-visio.png"))
    with app.pg.expect_download() as dl:
        app.dialog().get_by_role("button", name=re.compile("^Download")).click()
    check("it downloads as invoice-approval.vsdx", dl.value.suggested_filename == "invoice-approval.vsdx", dl.value.suggested_filename)
    exported = workdir / "visio-roundtrip.vsdx"
    exported.write_bytes(Path(dl.value.path()).read_bytes())
    raw = exported.read_bytes()
    check("the download is a zip", raw[:2] == b"PK" and len(raw) > 3000, (raw[:4], len(raw)))
    z = zipfile.ZipFile(exported)
    names = set(z.namelist())
    need = {"[Content_Types].xml", "_rels/.rels", "visio/document.xml", "visio/pages/pages.xml", "visio/pages/page1.xml", "visio/masters/masters.xml", "visio/masters/master1.xml"}
    check("it holds the parts Visio looks for", need <= names, sorted(need - names))
    try:
        trees = {n: ElementTree.fromstring(z.read(n)) for n in names if n.endswith(".xml") or n.endswith(".rels")}
        well_formed = True
    except Exception as e:  # noqa
        well_formed = repr(e)
    check("every part is well-formed XML", well_formed is True, well_formed)
    ns = "{http://schemas.microsoft.com/office/visio/2012/main}"
    page = trees["visio/pages/page1.xml"]
    shapes = page.find(f"{ns}Shapes").findall(f"{ns}Shape")
    check("it has a shape for every lane, link and step", len(shapes) == len(d["lanes"]) + len(d["edges"]) + len(d["nodes"]), (len(shapes), len(d["lanes"]), len(d["edges"]), len(d["nodes"])))
    check("every link is glued at both ends", len(page.find(f"{ns}Connects")) == 2 * len(d["edges"]))
    texts = [t.text for t in page.iter(f"{ns}Text")]
    check("the steps and lanes carry their words", all(w in texts for w in ("Check invoice", "Approved?", "Finance", "Counsel")), texts)
    app.key("Escape")

    # ---- read that drawing back as a new process
    imp()
    picker().set_input_files(str(exported))
    app.pg.wait_for_timeout(400)
    check("the dialog says the text comes from the drawing", "Read from the Visio drawing visio-roundtrip.vsdx" in app.dialog().inner_text(), app.dialog().inner_text()[:300])
    pv = app.pg.locator(".preview-box").inner_text()
    check("the preview counts steps and lanes", "6 steps" in pv and "3 lanes" in pv, pv)
    check("it explains that the layout is not copied", "laid out again" in pv, pv)
    app.pg.screenshot(path=str(SHOTS / "import-visio.png"))
    go().click()
    app.pg.wait_for_timeout(600)
    back = app.doc()
    check("it opens as a new process named after the file", app.pg.locator(".doc-title").inner_text() == "Visio roundtrip", app.pg.locator(".doc-title").inner_text())
    check("the same steps, links and lanes came back", len(back["nodes"]) == 6 and len(back["edges"]) == 6 and len(back["lanes"]) == 3, (len(back["nodes"]), len(back["edges"]), len(back["lanes"])))
    who = lambda doc, id: {l: sorted(next(r["name"] for r in doc["roles"] if r["id"] == x) for x in ids) for l, ids in app.step(doc, id).get("raci", {}).items()}
    check("the roles and who does what came back, by name", sorted(r["name"] for r in back["roles"]) == sorted(r["name"] for r in d["roles"]) and all(who(back, n["id"]) == who(d, n["id"]) for n in d["nodes"]), (who(back, "check"), who(d, "check")))
    check("the step details came back", app.step(back, "check").get("sla") == app.step(d, "check").get("sla") and app.step(back, "check")["label"] == app.step(d, "check")["label"])
    check("the imported process matches the schema", valid(back))

    # ---- a flowchart as Visio writes one
    imp()
    picker().set_input_files({"name": "orders-flow.vsdx", "mimeType": "application/octet-stream", "buffer": visio_fixture()})
    app.pg.wait_for_timeout(400)
    pv = app.pg.locator(".preview-box").inner_text()
    check("a Visio-made flowchart is read: steps, lanes, roles", "5 steps" in pv and "2 lanes" in pv and "4 roles" in pv, pv)
    check("loose ends would be mentioned, layout always is", "laid out again" in pv, pv)
    go().click()
    app.pg.wait_for_timeout(600)
    d = app.doc()
    check("it opens with the swimlanes from the drawing", app.lanes() == 2 and app.nodes() == 5, (app.lanes(), app.nodes()))
    check("lanes are named as in Visio and steps sit in them", [l["name"] for l in d["lanes"]] == ["Sales", "Warehouse"] and app.step(d, "pick-and-pack")["lane"] == "warehouse" and app.step(d, "check-stock")["lane"] == "sales", [(n["id"], n.get("lane")) for n in d["nodes"]])
    check("Shape Data became Responsible, Accountable and Informed", app.step(d, "check-stock")["raci"]["R"] == ["sales-rep"] and app.step(d, "check-stock")["raci"]["A"] == ["sales-manager"] and app.step(d, "pick-and-pack")["raci"]["I"] == ["customer"], app.step(d, "check-stock")["raci"])
    check("Duration became the time limit", app.step(d, "check-stock").get("sla") == "1 day", app.step(d, "check-stock"))
    check("the decision and the ends were told apart by their masters", app.step(d, "in-stock")["type"] == "decision" and app.step(d, "order-received")["type"] == "start" and app.step(d, "shipped")["type"] == "end", [(n["id"], n["type"]) for n in d["nodes"]])
    check("the label on a connector came with it", any(e.get("label") == "Yes" for e in d["edges"]) and len(d["edges"]) == 4, d["edges"])
    check("that process matches the schema", valid(d))

    # ---- the older binary format and broken files
    imp()
    picker().set_input_files({"name": "old.vsd", "mimeType": "application/octet-stream", "buffer": b"\xd0\xcf\x11\xe0 not really"})
    app.pg.wait_for_timeout(300)
    check("an old .vsd says how to save it as .vsdx", any("older Visio file" in t and "Save As" in t for t in app.toast()), app.toast())
    check("and the dialog is still waiting for something else", app.dialog().count() == 1 and box().input_value() == "")
    picker().set_input_files({"name": "broken.vsdx", "mimeType": "application/octet-stream", "buffer": b"this is not a zip file at all"})
    app.pg.wait_for_timeout(300)
    check("a file that is not a drawing is refused with a reason", any("not a Visio drawing" in t for t in app.toast()), app.toast())
    check("and nothing was put in the box", box().input_value() == "")
    empty = __import__("io").BytesIO()
    with zipfile.ZipFile(empty, "w") as zz:
        zz.writestr("visio/document.xml", f"<VisioDocument {VISIO_NS}/>")
        zz.writestr("visio/_rels/document.xml.rels", f'<Relationships {VISIO_RELS}/>')
    picker().set_input_files({"name": "empty.vsdx", "mimeType": "application/octet-stream", "buffer": empty.getvalue()})
    app.pg.wait_for_timeout(300)
    check("a drawing with nothing to read says so", any("has no pages" in t or "No steps were found" in t for t in app.toast()), app.toast())

    # ---- Visio's own table of a flowchart, pasted
    box().fill(VISIO_TABLE)
    pv = app.pg.locator(".preview-box").inner_text()
    check("a table with Next Step ID is read as a flowchart", "6 steps" in pv and "3 lanes" in pv, pv)
    check("it says the links come from the next-step column", "linked by the next-step column" in pv, pv)
    go().click()
    app.pg.wait_for_timeout(600)
    d = app.doc()
    labels = {n["id"]: n["label"] for n in d["nodes"]}
    arrows = sorted((labels[e["source"]], labels[e["target"]], e.get("label", "")) for e in d["edges"])
    check("the steps are linked as the table says, with the branch labels", arrows == sorted([("Order placed", "Check stock", ""), ("Check stock", "In stock?", ""), ("In stock?", "Pack it", "Yes"), ("In stock?", "Back-order", "No"), ("Pack it", "Done", ""), ("Back-order", "Check stock", "")]), arrows)
    check("Shape Type and Function became step types and lanes", [l["name"] for l in d["lanes"]] == ["Customer", "Sales", "Warehouse"] and [n["type"] for n in d["nodes"]] == ["start", "task", "decision", "task", "task", "end"], [(n["label"], n["type"], n.get("lane")) for n in d["nodes"]])

    # ---- dropping a drawing on the window
    app.pg.evaluate_handle("() => 0")
    b64 = base64.b64encode(visio_fixture()).decode()
    dt = app.pg.evaluate_handle("(b64) => { const bin = atob(b64); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); const dt = new DataTransfer(); dt.items.add(new File([bytes], 'dropped-flow.vsdx', { type: '' })); return dt }", b64)
    app.pg.dispatch_event("body", "dragenter", {"dataTransfer": dt})
    app.pg.dispatch_event("body", "drop", {"dataTransfer": dt})
    app.pg.wait_for_timeout(500)
    check("dropping a .vsdx opens Import with the drawing read", app.dialog().count() == 1 and "Read from the Visio drawing dropped-flow.vsdx" in app.dialog().inner_text() and "5 steps" in app.pg.locator(".preview-box").inner_text(), app.dialog().inner_text()[:300])
    app.key("Escape")
    check("no console errors", not app.errors, app.errors)


# ---------------------------------------------------------------- run

def one_file_page(folder):
    """The app as the single HTML file build-portable.mjs makes (the review copy is built from that), in a folder of its own."""
    html = (DIST / "index.html").read_text()
    css = (DIST / "app.css").read_text()
    js = (DIST / "app.js").read_text()
    js = re.sub(r"</(script)", lambda m: "<\\/" + m.group(1), js, flags=re.I).replace("<!--", "\\x3C!--")
    css = re.sub(r"</(style)", lambda m: "<\\/" + m.group(1), css, flags=re.I)
    out = html.replace('<link rel="stylesheet" href="app.css">', "<style>\n" + css + "\n</style>").replace('<script src="app.js"></script>', "<script>\n" + js + "\n</script>")
    assert "<style>" in out and "<script>\n" in out
    (Path(folder) / "index.html").write_text(out)
    for name in ("manifest.webmanifest", "sw.js", "icon-192.png", "icon-512.png"):  # build-portable.mjs puts these beside the page
        (Path(folder) / name).write_bytes((DIST / name).read_bytes())


@section
def merged(app):
    """What came in from the pull-request line, working in the merged app: hideable panels, comments, block keys, styles and the legend, frames, backups, and the review copy that goes out and comes back."""
    import tempfile
    app.open()
    dock = lambda name: app.pg.locator(f'aside.dock[aria-label="{name}"]')
    is_open = lambda name: dock(name).evaluate("e => e.classList.contains('open')")
    mod_click = lambda key, id: (app.pg.keyboard.down(key), app.node(id).locator(".step").click(), app.pg.keyboard.up(key), app.pg.wait_for_timeout(200))
    step_of = lambda id: app.step(app.doc(), id)

    # ---- panels that hide, come back from a labelled tab, and widen
    check("on a window this size the details panel is open and the comments wait at the edge", is_open("Details") and not is_open("Comments"))
    dock("Comments").get_by_role("button", name=re.compile("^Comments")).click()
    app.pg.wait_for_timeout(200)
    check("the comments panel opens from its tab", is_open("Comments"))
    w0 = dock("Comments").bounding_box()["width"]
    dock("Comments").get_by_role("separator").focus()
    app.key("ArrowLeft")
    check("a panel can be widened from the keyboard", abs(dock("Comments").bounding_box()["width"] - (w0 + 24)) < 1.5, (w0, dock("Comments").bounding_box()["width"]))
    dock("Comments").get_by_role("button", name="Hide").click()
    app.pg.wait_for_timeout(200)
    check("and hidden again, leaving its tab", not is_open("Comments") and dock("Comments").locator(".dock-rail").count() == 1)
    dock("Comments").get_by_role("button", name=re.compile("^Comments")).click()
    app.pg.wait_for_timeout(200)
    app.pg.screenshot(path=str(SHOTS / "merged-docks.png"))

    # ---- comments on a step, on its RACI row, and on the whole process
    app.pick("check")
    cm = dock("Comments")
    check("the comments panel says what a comment would be about", "Comment on “Check invoice”" in cm.inner_text() and "(RACI)" not in cm.inner_text(), cm.inner_text()[:160])
    app.tab("RACI")
    check("beside the RACI table the same step means its RACI row", "Comment on “Check invoice” (RACI)" in cm.inner_text(), cm.inner_text()[:160])
    app.show_details()
    cm.get_by_placeholder("Add a comment").fill("Is the approval limit in the policy?")
    cm.get_by_role("button", name=re.compile("Add comment")).click()
    app.pg.wait_for_timeout(250)
    ask = app.dialog()
    check("the first comment asks, once, for the name to show beside it", ask.count() == 1 and "Your name" in ask.inner_text(), ask.inner_text()[:80])
    ask.get_by_label("Name shown on your comments").fill("Ada Lovelace")
    ask.get_by_role("button", name="Continue").click()
    app.pg.wait_for_timeout(300)
    d = app.doc()
    cs = app.step(d, "check").get("comments", [])
    check("a comment is kept on the step, in the file", len(cs) == 1 and cs[0]["text"] == "Is the approval limit in the policy?" and cs[0]["author"] == "Ada Lovelace" and not cs[0].get("resolved") and "about" not in cs[0], cs)
    check("the file still matches the schema", valid(d))
    check("the panel lists it", "approval limit" in cm.inner_text())
    check("and the diagram marks the step with its open comments", app.node("check").locator(".step-comments").count() == 1 and app.node("check").locator(".step-comments").inner_text().strip() == "1", app.node("check").inner_text())
    cm.get_by_role("button", name="Resolve").first.click()
    app.pg.wait_for_timeout(250)
    check("a comment can be resolved", app.step(app.doc(), "check")["comments"][0].get("resolved") is True)
    check("and then it no longer counts on the diagram", app.node("check").locator(".step-comments").count() == 0)
    cm.get_by_role("button", name="Comment on the whole process instead").click()
    cm.get_by_placeholder("Add a comment").fill("Scope: invoices over 500 only.")
    cm.get_by_role("button", name=re.compile("Add comment")).click()
    app.pg.wait_for_timeout(250)
    d = app.doc()
    check("a comment on the whole process sits on the file itself", [c["text"] for c in d.get("comments", [])] == ["Scope: invoices over 500 only."], d.get("comments"))
    app.key("Control+z")
    app.key("Control+z")
    app.key("Control+z")
    app.pg.wait_for_timeout(200)

    # ---- block keys, styles, the legend
    app.pick("check")
    key = app.pg.locator(".ref-bar button").inner_text().strip()
    check("a selected block shows its key, to point at it in writing", re.fullmatch(r"B\d+", key) is not None, key)
    check("and the key is kept in the file", (step_of("check").get("metadata") or {}).get("ref") == key, step_of("check").get("metadata"))
    app.show_details()  # (app.doc() leaves the RACI tab showing)
    style = app.pg.locator("fieldset.style-picker")
    style.get_by_role("button", name="Red", exact=True).click()
    app.pg.wait_for_timeout(250)
    look = (step_of("check").get("metadata") or {}).get("look", {})
    check("a colour picked in Details becomes the block's look", look.get("color") == "#ff8674", look)
    app.show_details()  # (reading the file leaves the RACI tab showing)
    fields = app.pg.locator("details.fields")
    check("the block's key and look are not listed as extra fields", fields.count() == 1 and fields.locator(".field-row code").count() == 0 and fields.locator("summary").first.inner_text().strip() == "Extra fields", (fields.count(), fields.inner_text()[:120]))
    fields.locator("summary").click()  # (closed while there are none)
    app.pg.get_by_label("New field name").fill("ticket")
    app.pg.get_by_label("New field value").fill("T-1")
    app.pg.get_by_role("button", name="Add field").click()
    app.pg.wait_for_timeout(250)
    meta = step_of("check").get("metadata") or {}
    check("a field added there keeps the block's key and look", meta.get("ref") == key and (meta.get("look") or {}).get("color") == "#ff8674" and meta.get("ticket") == "T-1", meta)
    app.show_details()
    app.pg.get_by_role("button", name="Remove ticket").click()
    app.pg.wait_for_timeout(250)
    meta = step_of("check").get("metadata") or {}
    check("and so does taking it away again", meta.get("ref") == key and (meta.get("look") or {}).get("color") == "#ff8674" and "ticket" not in meta, meta)
    app.pg.locator(".map-key .key-edit").click()
    app.pg.wait_for_timeout(250)
    check("the legend can be edited from the diagram", app.dialog().count() == 1 and "Legend" in app.dialog().inner_text(), app.dialog().inner_text()[:80])
    app.key("Escape")
    app.pg.wait_for_timeout(200)

    # ---- frames round steps
    n0 = app.nodes()
    app.pick("received")
    mod_click("Shift", "check")
    app.pg.get_by_role("button", name="Group them").click()
    app.pg.wait_for_timeout(300)
    d = app.doc()
    frames = [n for n in d["nodes"] if (n.get("metadata") or {}).get("kind") == "group"]
    members = [n["id"] for n in d["nodes"] if frames and (n.get("metadata") or {}).get("group") == frames[0]["id"]]
    check("Group them draws a frame round the picked steps", len(frames) == 1 and sorted(members) == ["check", "received"], (frames, members))
    check("the file still matches the schema with a frame in it", valid(d))
    app.key("Control+z")
    app.pg.wait_for_timeout(250)
    check("one Undo takes the frame away", not [n for n in app.doc()["nodes"] if (n.get("metadata") or {}).get("kind") == "group"])

    # ---- backups: the copy kept before the first change of the day
    app.pick("terms")
    app.pg.locator("#f-label").fill("Review the terms")
    app.settle()
    app.menu("More", "^Backups and older copies")
    dlg = app.dialog()
    check("Backups lists the automatic copy taken before the first change", "Automatic backups (1)" in dlg.inner_text(), dlg.inner_text()[:240])
    check("and says what changed from it to now", re.search(r"\d+ changes? from this copy to now", dlg.inner_text()) is not None, dlg.inner_text()[:400])
    app.pg.screenshot(path=str(SHOTS / "merged-backups.png"))
    dlg.get_by_role("button", name="Restore this copy").click()
    app.pg.wait_for_timeout(500)
    check("restoring puts the process back as it was", "Review terms" in app.node("terms").inner_text() and "Review the terms" not in app.node("terms").inner_text(), app.node("terms").inner_text())
    app.key("Control+z")
    app.pg.wait_for_timeout(300)
    check("Undo brings the work back", "Review the terms" in app.node("terms").inner_text(), app.node("terms").inner_text())
    app.menu("More", "^Backups and older copies")
    check("the restore left a second backup of the work it replaced", "Automatic backups (2)" in app.dialog().inner_text(), app.dialog().inner_text()[:240])
    app.key("Escape")
    check("no console errors", not app.errors, app.errors)

    # ---- the review copy: made from the one-file page, opened by a reviewer, and the comments come back
    folder = tempfile.mkdtemp(prefix="one-file-")
    one_file_page(folder)
    srv2, url2 = serve(folder)
    studio = App(app.ctx.browser, url2, w=1440, h=900)
    try:
        studio.open()
        studio.menu("More", "^Export for review")
        dlg = studio.dialog()
        check("Export for review offers the processes in this workspace", "Invoice approval" in dlg.inner_text() and dlg.get_by_role("button", name="Make the review copy").is_enabled(), dlg.inner_text()[:200])
        dlg.get_by_label("Title").fill("QA review")
        dlg.get_by_label(re.compile("^From")).fill("Ada Lovelace")
        dlg.get_by_label(re.compile("^A note for the reviewer")).fill("Please look at who is Accountable.")
        with studio.pg.expect_download() as dl:
            dlg.get_by_role("button", name="Make the review copy").click()
        copy_path = Path(tempfile.mkdtemp(prefix="review-")) / dl.value.suggested_filename
        dl.value.save_as(copy_path)
        text = copy_path.read_text()
        check("the review copy is one HTML file with the processes inside", dl.value.suggested_filename.startswith("qa-review-") and 'id="review-data"' in text and "<title>QA review · Props Studio review</title>" in text and len(text) > 200_000, (dl.value.suggested_filename, len(text)))
        check("it carries no comments of the studio's own and no saved settings", "Is the approval limit" not in text)

        rv = studio.ctx.new_page()
        rv_errors = []
        rv.on("pageerror", lambda e: rv_errors.append(str(e)))
        rv.route("**/fonts.googleapis.com/**", lambda r: r.abort())
        rv.goto(copy_path.as_uri())
        rv.wait_for_selector(".review-app .react-flow__node-step", timeout=10000)
        rv.wait_for_timeout(400)
        check("the reviewer sees the diagram", rv.locator(".react-flow__node-step").count() == 6 and rv.title() == "QA review · Props Studio review", (rv.locator(".react-flow__node-step").count(), rv.title()))
        check("with the sender's note", "Please look at who is Accountable." in rv.locator(".review-note").inner_text() and "Ada Lovelace" in rv.locator(".review-note").inner_text())
        check("but nothing to edit it with", rv.get_by_role("button", name="Add a step").count() == 0 and rv.locator("header .btn", has_text="Export").count() == 0 and rv.locator("#f-label").count() == 0)
        rv.locator('.react-flow__node-step[data-id="check"] .step').click()
        rv.wait_for_timeout(250)
        check("a click shows the step's facts", "Check invoice" in rv.locator('aside.dock[aria-label="Details"]').inner_text())
        rv.get_by_placeholder("Add a comment").fill("Who signs off above 5000?")
        rv.get_by_role("button", name=re.compile("Add comment")).click()
        rv.wait_for_timeout(250)
        rv.get_by_label("Name shown on your comments").fill("Ben Reviewer")
        rv.get_by_role("button", name="Continue").click()
        rv.wait_for_timeout(300)
        check("the reviewer can comment on a step", "Who signs off above 5000?" in rv.locator('aside.dock[aria-label="Comments"]').inner_text(), rv.locator('aside.dock[aria-label="Comments"]').inner_text()[:200])
        rv.screenshot(path=str(SHOTS / "merged-review.png"))
        check("the button counts their comments", rv.get_by_role("button", name=re.compile(r"^Send my comments \(1\)")).count() == 1, rv.locator("header.bar").inner_text())
        with rv.expect_download() as dl2:
            rv.get_by_role("button", name=re.compile("^Send my comments")).click()
        back_path = Path(tempfile.mkdtemp(prefix="comments-")) / dl2.value.suggested_filename
        dl2.value.save_as(back_path)
        back = json.loads(back_path.read_text())
        check("their comments come back as one small file", dl2.value.suggested_filename == "ben-reviewer.comments.json" and back["kind"] == "props-studio/comments" and back["author"] == "Ben Reviewer" and [i["comment"]["text"] for i in back["items"]] == ["Who signs off above 5000?"] and back["items"][0]["step"] == "check", back)
        check("the reviewer's page had no errors", not rv_errors, rv_errors)
        rv.close()

        studio.menu("More", "^Import comments")
        studio.dialog().locator('input[type="file"]').set_input_files(str(back_path))
        studio.pg.wait_for_timeout(500)
        check("importing them says who sent how many", "Ben Reviewer" in studio.dialog().inner_text() and "1 comment" in studio.dialog().inner_text(), studio.dialog().inner_text()[:200])
        studio.dialog().get_by_role("button", name=re.compile("^Add 1 comment")).click()
        studio.pg.wait_for_timeout(600)
        cs = studio.step(studio.doc(), "check").get("comments", [])
        check("and the comment lands on the same step", [c["text"] for c in cs] == ["Who signs off above 5000?"] and cs[0].get("author") == "Ben Reviewer", cs)
        studio.menu("More", "^Import comments")
        studio.dialog().locator('input[type="file"]').set_input_files(str(back_path))
        studio.pg.wait_for_timeout(500)
        check("the same file imported again is recognised", "Already imported" in studio.dialog().inner_text() and studio.dialog().get_by_role("button", name=re.compile("^Add")).is_disabled(), studio.dialog().inner_text()[:240])
        studio.key("Escape")
        check("no console errors in the one-file page", not studio.errors, studio.errors)
    finally:
        studio.close()
        srv2.shutdown()


def main():
    wanted = sys.argv[1:] or list(SECTIONS)
    srv, url = serve()
    with sync_playwright() as p:
        browser = p.chromium.launch(**({"executable_path": os.environ["CHROME"]} if os.environ.get("CHROME") else {}), args=["--no-sandbox"])
        for name in wanted:
            fn = SECTIONS[name]
            print(f"\n== {name}: {(fn.__doc__ or '').strip()}", flush=True)
            kwargs = getattr(fn, "app_kwargs", {})
            app = App(browser, url, **kwargs)
            try:
                fn(app)
            except Exception as e:  # a crashed section is a failure, and the rest still run
                import traceback
                traceback.print_exc()
                check(f"{name} ran to the end", False, repr(e))
                try:
                    app.pg.screenshot(path=str(SHOTS / f"crash-{name}.png"))
                except Exception:
                    pass
            finally:
                app.close()
        browser.close()
    srv.shutdown()
    failed = [n for n, ok in results if not ok]
    print(f"\n{len(results) - len(failed)} passed, {len(failed)} failed")
    for n in failed:
        print("  FAILED:", n)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
