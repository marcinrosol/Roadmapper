(function () {
  "use strict";

  /**
   * board.js — the entire client-side Gantt/roadmap board UI.
   *
   * This is a single vanilla-JS IIFE with no external dependencies and no
   * build step (no bundler, no transpiler, no npm packages — it is loaded
   * directly as a <script> tag by projects/board.html). It talks to the
   * Django REST backend purely over `fetch`, and owns all DOM rendering by
   * hand (no templating library, no virtual DOM): every render pass tears
   * down and rebuilds the relevant DOM subtree from the in-memory `tasks`/
   * `projects`/`links`/`transitions`/`markers` arrays.
   *
   * At a glance, it renders:
   *  - a "portfolio" view (all projects) and a per-project drill-in view,
   *  - a left-hand task tree with recursive parent/child hierarchy, where
   *    summary rows roll up their children's dates/budget/status,
   *  - a right-hand timeline with dependency arrows (solid) and cross-task
   *    "transition" arrows (dashed), plus milestones/key events/decision
   *    points/demonstrations ("markers"), drawn on their task's bar and listed on their own
   *    rows under that task in the tree,
   *  - an optional critical-path highlight for the open project,
   *  - fiscal-year/quarter/month bands across the top of the timeline,
   *  - and docked drawers (sidebars) for creating/editing tasks and projects
   *    that write back to the API and patch the in-memory state in place.
   *
   * The file is organized into sections marked with banner comments like
   * `/* ============ section name ============ *\/` (constants, API layer,
   * data, accessors, hierarchy, state, range, filtering, critical path,
   * derived rows, rendering, toast, scroll sync, drawer, snapshot, init).
   * Read top to bottom, later sections generally depend on earlier ones.
   */

  /* ============ constants ============ */
  var ROW_H = 40;
  var DAY_MS = 86400000;
  var TODAY = (function () {
    var d = new Date();
    return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  })();

  var PROJECT_COLORS = ['#3C6E9E', '#2E6E5E', '#C98A2C', '#6E4C8A', '#8A5A44', '#4C7A4C'];

  // Marker types attached to a task and anchored at a specific date. A marker's
  // `description` is its name, shown on its own row under the task in the tree. Each type has a fixed semantic color,
  // the same regardless of which project the task belongs to.
  var MARKER_TYPES = {
    milestone: { symbol: '◆', color: '#D4AF00', label: 'Milestone' },
    key_event: { symbol: '▲', color: '#D97706', label: 'Key event' },
    decision_point: { symbol: '✛', color: '#7C3AED', label: 'Decision point' },
    demonstration: { symbol: '✚', color: '#0F766E', label: 'Demonstration' },
  };

  // The parts of the roadmap that projects are grouped into, from top to bottom
  // (the same as Project.Section on the server). Projects without one come last.
  var SECTIONS = [
    { key: 'transitions', label: 'Transitions', color: '#0F766E', tint: '#EDF6F4' },
    { key: 'program', label: 'Program', color: '#1F5F8B', tint: '#EEF4F8' },
    { key: 'leveraged_technology', label: 'Leveraged Technology', color: '#5B4B8A', tint: '#F3F1F8' },
    { key: '', label: 'Unassigned', color: '#647080', tint: '' },
  ];
  function sectionOf(p) { return SECTIONS.filter(function (s) { return s.key === p.section; })[0] || SECTIONS[SECTIONS.length - 1]; }

  function fmtBudgetM(dollars) { return '$' + (parseFloat(dollars || 0) / 1e6).toFixed(1) + 'M'; } // e.g. "$1.2M"
  function fmtBudget(dollars) { return '$' + Math.round(parseFloat(dollars || 0)).toLocaleString('en-US'); } // e.g. "$1,234"
  function parseDate(s) { var p = s.split('-'); return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])); } // "YYYY-MM-DD" -> UTC midnight Date, so day math never shifts across local timezones/DST
  function fmtDate(d) { return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0'); } // Date -> "YYYY-MM-DD" (inverse of parseDate)
  // Date -> short human label, e.g. "Mar 4".
  function fmtShort(d) {
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return months[d.getUTCMonth()] + ' ' + d.getUTCDate();
  }
  function addDays(d, n) { return new Date(d.getTime() + n * DAY_MS); }
  function dayDiff(a, b) { return Math.round((b.getTime() - a.getTime()) / DAY_MS); }

  // --- Federal fiscal year helpers ---
  // The US federal fiscal year starts Oct 1 of the *previous* calendar year and
  // is named after the calendar year it ends in: FY26 = Oct 1 2025 -> Sep 30 2026.
  // All of these treat dates as UTC-midnight (see parseDate) so month/day
  // comparisons are pure calendar math with no timezone surprises.

  // Which fiscal year a date falls in: Oct(9)-Dec roll forward into next calendar year's FY.
  function fiscalYearOf(d) { var y = d.getUTCFullYear(), m = d.getUTCMonth(); return (m >= 9) ? y + 1 : y; }
  function fyStart(fy) { return new Date(Date.UTC(fy - 1, 9, 1)); } // Oct 1 of (fy - 1)
  function fyEnd(fy) { return new Date(Date.UTC(fy, 9, 1)); } // exclusive end = Oct 1 of fy (i.e. start of next FY)
  // Federal fiscal quarter (Q1 = Oct-Dec, Q2 = Jan-Mar, Q3 = Apr-Jun, Q4 = Jul-Sep).
  function fiscalQuarterOf(d) {
    var m = d.getUTCMonth();
    if (m >= 9) return 1;
    if (m <= 2) return 2;
    if (m <= 5) return 3;
    return 4;
  }
  // Start date of fiscal quarter q within fiscal year fy.
  function quarterStart(fy, q) {
    var map = { 1: [fy - 1, 9], 2: [fy, 0], 3: [fy, 3], 4: [fy, 6] };
    return new Date(Date.UTC(map[q][0], map[q][1], 1));
  }
  function quarterEnd(fy, q) { return q === 4 ? fyEnd(fy) : quarterStart(fy, q + 1); } // exclusive end; Q4 ends the FY

  // Splits [rangeStart, rangeEnd) into one segment per fiscal year, clipped to
  // the range, for drawing the "FY26" bands across the top of the timeline.
  function getFYSegments(rangeStart, rangeEnd) {
    var segs = [];
    var fy = fiscalYearOf(rangeStart);
    var cursor = fyStart(fy) < rangeStart ? rangeStart : fyStart(fy);
    while (cursor < rangeEnd) {
      var end = fyEnd(fy);
      segs.push({ fy: fy, start: cursor, end: end > rangeEnd ? rangeEnd : end });
      cursor = end; fy++;
    }
    return segs;
  }
  // Same idea as getFYSegments but one segment per fiscal quarter, for the "Q1"/"Q2"/... band row.
  function getQuarterSegments(rangeStart, rangeEnd) {
    var segs = [];
    var fy = fiscalYearOf(rangeStart), q = fiscalQuarterOf(rangeStart);
    var cursor = rangeStart;
    while (cursor < rangeEnd) {
      var end = quarterEnd(fy, q);
      segs.push({ fy: fy, q: q, start: cursor, end: end > rangeEnd ? rangeEnd : end });
      cursor = end;
      q++; if (q > 4) { q = 1; fy++; }
    }
    return segs;
  }

  /* ============ API layer ============ */
  // Reads the Django CSRF token out of the `csrftoken` cookie (set by Django
  // on any page render) so it can be echoed back as the X-CSRFToken header —
  // Django's CSRF protection requires this for any unsafe (POST/PATCH/DELETE)
  // request, including same-origin fetch() calls like this board's.
  function getCookie(name) {
    var match = document.cookie.match("(^|;\\s*)" + name + "=([^;]*)");
    return match ? decodeURIComponent(match[2]) : null;
  }

  var savesRunning = 0; // requests on their way, for the save status
  // Thin JSON fetch wrapper shared by every Api.* call below: attaches the
  // CSRF header, JSON-encodes the body, and normalizes failures into a
  // rejected promise with a human-readable .message (falling back to raw
  // response text if the error body isn't JSON) so callers can show it
  // directly in a drawer's error box.
  function apiRequest(method, url, body) {
    savesRunning++;
    updateSaveStatus();
    return sendRequest(method, url, body).finally(function () { savesRunning--; updateSaveStatus(); });
  }
  function sendRequest(method, url, body) {
    return fetch(url, {
      method: method,
      headers: {
        "Content-Type": "application/json",
        "X-CSRFToken": getCookie("csrftoken"),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      keepalive: true, // lets a save finish while the page is being closed
    }).catch(function () {
      throw new Error('The server can\'t be reached.');
    }).then(function (response) {
      if (!response.ok) {
        return response.text().then(function (text) {
          var message = text;
          try {
            var parsed = JSON.parse(text);
            message = Array.isArray(parsed) ? parsed.join(" ") : (parsed.detail || JSON.stringify(parsed));
          } catch (e) { /* keep raw text */ }
          var err = new Error(message || ("Request failed (" + response.status + ")"));
          err.status = response.status;
          throw err;
        });
      }
      if (response.status === 204) return {};
      return response.json();
    });
  }

  // Thin REST client for the board's five resource types. Every method is a
  // one-line wrapper around apiRequest + the resource's DRF URL; callers are
  // responsible for patching the in-memory arrays (tasks/links/etc.) and
  // calling rebuildIndexes()/render() afterwards — this layer does no caching.
  var Api = {
    createTask: function (data) { return apiRequest("POST", window.BOARD_API_TASKS_URL, data); },
    updateTask: function (id, data) { return apiRequest("PATCH", window.BOARD_API_TASKS_URL + id + "/", data); },
    deleteTask: function (id) { return apiRequest("DELETE", window.BOARD_API_TASKS_URL + id + "/"); },
    createLink: function (data) { return apiRequest("POST", window.BOARD_API_LINKS_URL, data); },
    deleteLink: function (id) { return apiRequest("DELETE", window.BOARD_API_LINKS_URL + id + "/"); },
    createProject: function (data) { return apiRequest("POST", window.BOARD_API_PROJECTS_URL, data); },
    updateProject: function (id, data) { return apiRequest("PATCH", window.BOARD_API_PROJECTS_URL + id + "/", data); },
    reorderProjects: function (ids, sections) { return apiRequest("POST", window.BOARD_REORDER_URL, { projects: ids, sections: sections }); },
    deleteProject: function (id) { return apiRequest("DELETE", window.BOARD_API_PROJECTS_URL + id + "/"); },
    createTransition: function (data) { return apiRequest("POST", window.BOARD_API_TRANSITIONS_URL, data); },
    updateTransition: function (id, data) { return apiRequest("PATCH", window.BOARD_API_TRANSITIONS_URL + id + "/", data); },
    deleteTransition: function (id) { return apiRequest("DELETE", window.BOARD_API_TRANSITIONS_URL + id + "/"); },
    createMarker: function (data) { return apiRequest("POST", window.BOARD_API_MARKERS_URL, data); },
    updateMarker: function (id, data) { return apiRequest("PATCH", window.BOARD_API_MARKERS_URL + id + "/", data); },
    deleteMarker: function (id) { return apiRequest("DELETE", window.BOARD_API_MARKERS_URL + id + "/"); },
  };

  /* ============ data ============ */
  // The board's entire client-side state lives in these module-level arrays,
  // fetched once from BOARD_DATA_URL at startup (see the "init" section at
  // the bottom) and mutated in place by drawer save/delete handlers. There is
  // no framework-managed reactivity: every mutation is followed by an
  // explicit rebuildIndexes() + render() call.
  var projects = [];
  var tasks = [];
  var links = [];
  var transitions = [];
  var markers = [];
  var canEdit = {};
  var currentUserId = null;
  var dependsOnIndex = {}; // successor id -> [predecessor task ids]
  var transitionsFromIndex = {}; // from_task id -> [transition objects]
  var markersByTask = {}; // task id -> [marker objects]
  var markersByProject = {}; // project id -> [markers on the project itself, not on a task]
  var projectById = {};
  var taskById = {};
  var focusedMarkerId = null;
  var focusedTaskId = null;
  var lastRows = [];
  var lastSections = []; // where each section is in lastRows: { section, start, end } (All Projects only)

  // Rebuilds every id -> object/list lookup table from the flat arrays above.
  // Must be called after any mutation to projects/tasks/links/transitions/
  // markers (create, update, delete) so the derived indexes stay in sync —
  // nothing here is incrementally maintained.
  function rebuildIndexes() {
    // Keeps the order within each section.
    projects.sort(function (a, b) { return SECTIONS.indexOf(sectionOf(a)) - SECTIONS.indexOf(sectionOf(b)); });
    projectById = {};
    projects.forEach(function (p) { projectById[p.id] = p; });
    taskById = {};
    tasks.forEach(function (t) { taskById[t.id] = t; });
    dependsOnIndex = {};
    links.forEach(function (l) {
      dependsOnIndex[l.successor] = dependsOnIndex[l.successor] || [];
      dependsOnIndex[l.successor].push(l.predecessor);
    });
    transitionsFromIndex = {};
    transitions.forEach(function (tr) {
      transitionsFromIndex[tr.from_task] = transitionsFromIndex[tr.from_task] || [];
      transitionsFromIndex[tr.from_task].push(tr);
    });
    markersByTask = {};
    markersByProject = {};
    markers.forEach(function (m) {
      var index = m.task ? markersByTask : markersByProject, key = m.task || m.project;
      index[key] = index[key] || [];
      index[key].push(m);
    });
  }

  // Project's display color: an explicit p.color if set, else a deterministic
  // fallback picked from the fixed palette by project id.
  function projectColor(p) {
    return p.color || PROJECT_COLORS[p.id % PROJECT_COLORS.length];
  }
  // A task's own color, or else that of the nearest task above it with one, or
  // else the project's.
  function taskColor(t) { return t.color || inheritedColor(t.parent, t.project); }
  function inheritedColor(parentId, projectId) {
    for (var t = taskById[parentId], guard = 0; t && guard < 30; t = taskById[t.parent], guard++) if (t.color) return t.color;
    return projectColor(projectById[projectId]);
  }

  /* ============ accessors ============ */
  function taskStartDate(t) { return parseDate(t.start_date); }
  function taskEndDate(t) { return parseDate(t.end_date); }
  function taskParentId(t) { return t.parent; }
  function taskProjectId(t) { return t.project; }

  /* ============ hierarchy ============ */
  function childrenOf(taskId) { return tasks.filter(function (t) { return (t.parent || null) === taskId; }); }
  function isLeaf(taskId) { return childrenOf(taskId).length === 0; }
  // All descendant task ids of taskId (children, grandchildren, ...), depth-first.
  // `seen` guards against revisiting the same id twice if the tree data is
  // malformed (e.g. a task that ends up its own descendant).
  function descendantIds(taskId, seen) {
    seen = seen || {};
    var ids = [];
    childrenOf(taskId).forEach(function (c) {
      if (seen[c.id]) return;
      seen[c.id] = true;
      ids.push(c.id);
      ids = ids.concat(descendantIds(c.id, seen));
    });
    return ids;
  }
  // Height of the subtree rooted at taskId (0 for a leaf). depthGuard caps
  // recursion at 20 levels so a corrupt/cyclic parent chain (e.g. bad data
  // from a bulk import) can't blow the call stack — it just silently treats
  // anything past that depth as a leaf.
  function taskSubtreeDepth(taskId, depthGuard) {
    depthGuard = depthGuard || 0;
    var kids = childrenOf(taskId);
    if (kids.length === 0 || depthGuard > 20) return 0;
    return 1 + kids.reduce(function (mx, k) { return Math.max(mx, taskSubtreeDepth(k.id, depthGuard + 1)); }, 0);
  }
  // Top-level (parentless) tasks visible in the current view: all projects'
  // top-level tasks in portfolio view, or just the open project's in drill-in view.
  function topLevelTasksInScope() {
    if (state.view === 'portfolio') {
      return tasks.filter(function (t) { return !t.parent; });
    }
    var project = projectById[state.view];
    return project ? tasks.filter(function (t) { return t.project === project.id && !t.parent; }) : [];
  }
  // Highest useful value for the "Collapse to level" dropdown: 1 (just
  // projects expanded) plus however many levels of task nesting actually
  // exist in the current view, so "Expand all" always reaches the deepest task.
  function computeMaxCollapseLevel() {
    var topTasks = topLevelTasksInScope();
    var taskDepth = topTasks.reduce(function (mx, t) { return Math.max(mx, taskSubtreeDepth(t.id)); }, 0);
    return 1 + taskDepth;
  }
  // Expands (sets state.expanded[id] = true) every task whose depth from a
  // top-level task is <= maxDepth, walking each top-level task's subtree.
  function expandTasksToDepth(maxDepth) {
    if (maxDepth < 0) return;
    function walk(taskId, depth) {
      var kids = childrenOf(taskId);
      if (kids.length === 0) return;
      if (depth <= maxDepth) {
        state.expanded[taskId] = true;
        kids.forEach(function (k) { walk(k.id, depth + 1); });
      }
    }
    topLevelTasksInScope().forEach(function (t) { walk(t.id, 0); });
  }

  // Expands every ancestor row (and the owning project's row) of a task, so a
  // task nested under collapsed parents can be scrolled into view.
  function expandAncestorsOf(taskId) {
    var t = taskById[taskId];
    var guard = 0;
    while (t && t.parent && guard < 30) {
      state.expanded[t.parent] = true;
      t = taskById[t.parent];
      guard++;
    }
    var top = taskById[taskId];
    var topGuard = 0;
    while (top && top.parent && topGuard < 30) { top = taskById[top.parent]; topGuard++; }
    if (top) state.expanded['p' + top.project] = true;
  }

  // Focuses a marker: expands whatever's collapsed so its row exists, marks it
  // as the focused marker (drives the highlight styling on both the timeline
  // badge and the legend card), re-renders, then scrolls both into view.
  function focusMarker(markerId) {
    var m = markers.filter(function (x) { return x.id === markerId; })[0];
    if (!m) return;
    if (m.task) expandAncestorsOf(m.task);
    else state.expanded['p' + m.project] = true;
    focusedMarkerId = markerId;
    render();
    requestAnimationFrame(function () {
      var el = document.querySelector('.board-task-marker[data-marker-id="' + markerId + '"]');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
      var card = document.querySelector('.board-marker-card[data-marker-id="' + markerId + '"]');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }

  // Highlights a task's row in the left-hand tree when its bar is clicked on
  // the gantt, mirroring how clicking a marker badge highlights its legend card.
  function focusTask(taskId) {
    focusedTaskId = taskId;
    renderLabels(lastRows || []);
    var el = document.querySelector('.board-row-label[data-task-id="' + taskId + '"]');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  // Resets all expand/collapse state and re-expands rows up to `level` (0 =
  // everything collapsed, 1 = just projects open, 2+ = that many task levels
  // open too), driven by the "Collapse to level" dropdown.
  function applyCollapseLevel(level) {
    level = parseInt(level, 10);
    state.expanded = {};
    if (state.view === 'portfolio') {
      if (level >= 1) projects.forEach(function (p) { state.expanded['p' + p.id] = true; });
    } else {
      var project = projectById[state.view];
      if (project && level >= 1) state.expanded['p' + project.id] = true;
    }
    expandTasksToDepth(level - 2);
    state.collapseLevel = level;
    render();
  }
  function renderCollapseLevelControl() {
    var select = document.getElementById('board-collapse-level');
    var maxLevel = computeMaxCollapseLevel();
    var options = [];
    // When rows were expanded/collapsed by hand (via row chevrons) rather than
    // through this control, state.collapseLevel is null — show a placeholder
    // so the control's displayed value doesn't silently claim to already match
    // "Collapse all"/etc., which would stop a re-selection from firing change.
    if (state.collapseLevel === null) {
      options.push('<option value="" selected disabled>—</option>');
    }
    for (var i = 0; i <= maxLevel; i++) {
      var label = i === 0 ? 'Collapse all' : (i === maxLevel ? 'Expand all (' + i + ')' : String(i));
      options.push('<option value="' + i + '">' + label + '</option>');
    }
    select.innerHTML = options.join('');
    if (state.collapseLevel !== null) select.value = String(Math.min(state.collapseLevel, maxLevel));
    select.onchange = function () {
      if (select.value === '') return;
      applyCollapseLevel(select.value);
    };
  }

  // ---- Recursive rollup functions ----
  // A "summary" task (one with children) has no start/end/budget/
  // status of its own in any meaningful sense — the four functions below
  // (taskRange, taskMoney, taskStatusRollup) derive
  // those values on the fly by recursing down to its leaf descendants and
  // aggregating. They're called every render (rendering is cheap enough
  // that caching hasn't been needed) and share the same shape: a leaf task
  // (childrenOf(taskId).length === 0) returns its own field, a summary task
  // combines its children's rolled-up values. `depthGuard` (capped at 20)
  // exists purely so a malformed/cyclic parent chain can't recurse forever —
  // past that depth a node is just treated as if it were a leaf.

  // Rolled-up {start, end} span of a task: the earliest start and latest end
  // across all of its descendant leaves (a summary task's bar always spans
  // exactly its children's combined date range).
  function taskRange(taskId, depthGuard) {
    depthGuard = depthGuard || 0;
    var t = taskById[taskId];
    if (!t) return { start: TODAY, end: TODAY };
    var kids = childrenOf(taskId);
    if (kids.length === 0 || depthGuard > 20) return { start: taskStartDate(t), end: taskEndDate(t) };
    var mn = null, mx = null;
    kids.forEach(function (k) {
      var r = taskRange(k.id, depthGuard + 1);
      if (mn === null || r.start < mn) mn = r.start;
      if (mx === null || r.end > mx) mx = r.end;
    });
    return { start: mn, end: mx };
  }
  // Rolled-up status: worst-case aggregation, not an average — a summary
  // task is 'at_risk' if *any* descendant is at_risk (risk is contagious
  // upward), 'complete' only if *every* descendant is complete, and
  // 'on_track' otherwise (the default/optimistic middle state).
  function taskStatusRollup(taskId, depthGuard) {
    depthGuard = depthGuard || 0;
    var t = taskById[taskId];
    if (!t) return 'on_track';
    var kids = childrenOf(taskId);
    if (kids.length === 0 || depthGuard > 20) return t.status;
    var statuses = kids.map(function (k) { return taskStatusRollup(k.id, depthGuard + 1); });
    if (statuses.indexOf('at_risk') > -1) return 'at_risk';
    if (statuses.every(function (s) { return s === 'complete'; })) return 'complete';
    return 'on_track';
  }

  // ---- Money ----
  // Any task can have an amount (budget) with one funding type, and so can a
  // project (own_budget). One with (sub)tasks counts what they add up to, plus whatever is left of its own
  // amount under its own type; if they exceed it, only the subtasks count (and
  // it's flagged, see moneyOver). So nothing is ever counted twice. Obligated +
  // allocated is the total budget; unfunded money is on top of that, and leveraged
  // money (someone else's) is only ever shown by itself. The
  // server's Project.budget follows the same rule.
  var FUNDING_LABEL = { obligated: 'Obligated', allocated: 'Allocated', unfunded: 'Unfunded', leveraged: 'Leveraged' };
  // The funding being edited in the open form, before it's saved, so that every
  // total above it can follow along: { key, amount, type }, plus the project,
  // parent and dates for a new task. `key` is formKey() of the task or project, or 'new'.
  var moneyDraft = null;
  function formKey(kind, id) { return id ? kind + id : 'new'; }
  // A task's or project's own amount and type, as currently typed or else saved.
  function ownFunding(kind, id) {
    if (moneyDraft && moneyDraft.key === formKey(kind, id)) return moneyDraft;
    var item = kind === 'task' ? taskById[id] : projectById[id];
    return { amount: parseFloat((kind === 'task' ? item.budget : item.own_budget) || 0), type: item.funding_type };
  }
  // Adds a not-yet-created task to the sum for the parent (null = top level) it's going under.
  function addNewTaskDraft(sum, pid, parentId) {
    var d = moneyDraft;
    if (!d || d.key !== 'new' || d.project !== pid || d.parent !== parentId) return sum;
    return addMoney(sum, withOwnMoney(noMoney(), d.amount, d.type));
  }
  // Sets or clears (null) the draft and redraws everything that shows money.
  function setMoneyDraft(draft) {
    if (!draft && !moneyDraft) return;
    moneyDraft = draft;
    renderStats();
    renderLabels(lastRows);
    renderTimeline(lastRows, computeMarkerNumbers());
    renderObligatedTrack();
  }
  function noMoney() { return { obligated: 0, allocated: 0, unfunded: 0, leveraged: 0 }; }
  function addMoney(a, b) { return { obligated: a.obligated + b.obligated, allocated: a.allocated + b.allocated, unfunded: a.unfunded + b.unfunded, leveraged: a.leveraged + b.leveraged }; }
  function allMoney(m) { return m.obligated + m.allocated + m.unfunded + m.leveraged; }
  function cents(n) { return Math.round(n * 100) / 100; } // drops floating-point dust before comparing
  // What a task's subtasks add up to, plus the rest of its own amount.
  function withOwnMoney(below, amount, type) {
    var money = addMoney(below, noMoney());
    money[type] += Math.max(cents(amount - allMoney(below)), 0);
    return money;
  }
  function subtaskMoney(taskId, depthGuard) {
    var sum = childrenOf(taskId).reduce(function (sum, k) { return addMoney(sum, taskMoney(k.id, depthGuard)); }, noMoney());
    return addNewTaskDraft(sum, taskById[taskId].project, taskId);
  }
  function taskMoney(taskId, depthGuard) {
    depthGuard = depthGuard || 0;
    var own = ownFunding('task', taskId);
    var below = depthGuard > 20 ? noMoney() : subtaskMoney(taskId, depthGuard + 1);
    return withOwnMoney(below, own.amount, own.type);
  }
  // How far a task's subtasks exceed its own amount (0 if they don't, or if it
  // has no amount of its own to check against).
  function moneyOver(taskId) {
    return amountOver(ownFunding('task', taskId).amount, subtaskMoney(taskId));
  }
  function amountOver(amount, below) {
    return amount ? Math.max(cents(allMoney(below) - amount), 0) : 0;
  }
  // What a project's tasks add up to, without its own amount.
  function projectTasksMoney(pid) {
    var sum = topLevelTasks(pid).reduce(function (sum, t) { return addMoney(sum, taskMoney(t.id)); }, noMoney());
    return addNewTaskDraft(sum, pid, null);
  }
  function projectMoney(pid) {
    var own = ownFunding('project', pid);
    return withOwnMoney(projectTasksMoney(pid), own.amount, own.type);
  }
  // Everything whose own amount is exceeded by what's under it, in one project
  // or in all of them (pid null). `clear` removes that amount.
  function fundingWarnings(pid) {
    var found = [];
    projects.forEach(function (p) {
      if (pid !== null && p.id !== pid) return;
      var below = projectTasksMoney(p.id), amount = ownFunding('project', p.id).amount;
      if (amountOver(amount, below) > 0) {
        found.push({ name: p.name, amount: amount, sum: allMoney(below), clear: function () {
          return Api.updateProject(p.id, { own_budget: 0 }).then(function (saved) { Object.assign(p, saved); syncOpenForm(formKey('project', p.id), { 'bf-budget': '' }); });
        } });
      }
      tasks.forEach(function (t) { if (t.project === p.id && moneyOver(t.id) > 0) found.push(taskWarning(t)); });
    });
    return found;
  }
  function taskWarning(t) {
    return { name: t.name, amount: ownFunding('task', t.id).amount, sum: allMoney(subtaskMoney(t.id)), clear: function () {
      return Api.updateTask(t.id, { budget: 0 }).then(function (saved) { Object.assign(t, saved); syncOpenForm(formKey('task', t.id), { 'bf-budget': '' }); });
    } };
  }
  function totalBudget(money) { return money.obligated + money.allocated; }
  function moneyText(money) {
    return Object.keys(FUNDING_LABEL).map(function (k) { return FUNDING_LABEL[k] + ' ' + fmtBudget(money[k]); }).join(' · ');
  }
  // The trackers as a small table, for the read-only sections of the drawers.
  function moneyTableHTML(money) {
    function row(label, amount, cls) { return '<tr' + (cls ? ' class="' + cls + '"' : '') + '><td>' + label + '</td><td>' + fmtBudget(amount) + '</td></tr>'; }
    return '<table class="board-money-table">' +
      row('Obligated', money.obligated) + row('Allocated', money.allocated) + row('Total budget', totalBudget(money), 'total') +
      row('Unfunded', money.unfunded) + row('Total with unfunded', totalBudget(money) + money.unfunded, 'total') + '</table>';
  }
  // Reads a typed amount: "25000", "$25,000", "25k", "1.5M". Blank is 0;
  // returns null if it isn't a non-negative number.
  function parseMoney(text) {
    var match = /^\$?(\d+\.?\d*|\.\d+)([kmb]?)$/i.exec(text.replace(/[\s,]/g, ''));
    if (!text.trim()) return 0;
    if (!match) return null;
    var scale = { k: 1e3, m: 1e6, b: 1e9 }[match[2].toLowerCase()] || 1;
    return Math.round(parseFloat(match[1]) * scale * 100) / 100;
  }

  var STATUS_LABEL = { on_track: 'On track', at_risk: 'At risk', complete: 'Complete' };

  // Set in the file made by "Export HTML": there's no server to load from or save
  // to, and nobody can edit anything (canEdit is empty).
  var viewOnly = !!window.BOARD_VIEW_ONLY;

  /* ============ state ============ */
  // All UI state that isn't derived from the server data lives here: which
  // view is open, which rows are expanded, active search/filter, zoom, etc.
  // Every mutation to this object is followed by a render() call — there's
  // no separate "state changed" event system.
  var state = {
    view: 'portfolio',
    expanded: {},
    range: null,
    search: '',
    statusFilter: 'all',
    showCritical: false,
    pxPerDay: 22,
    zoomFit: viewOnly, // zoomed to where everything just fits: keeps everything in view as sizes and dates change
    markerSort: 'date',
    collapseLevel: 0,
  };

  // Drill into a project's own view, defaulting its row to expanded the first time
  // (so tasks show immediately) while respecting a prior manual collapse/expand.
  // Clicking a project's row or bar opens the project or, if it's already open,
  // its edit form.
  function clickProject(projectId) {
    if (state.view !== projectId) enterProject(projectId);
    else if (canEdit[projectId]) openProjectDrawer(projectId);
    else openProjectDetails(projectById[projectId]);
  }
  function enterProject(projectId) {
    state.view = projectId;
    if (!(('p' + projectId) in state.expanded)) state.expanded['p' + projectId] = true;
    render();
  }

  /* ============ range ============ */
  var MAX_ZOOM = 40; // pixels per day
  // Computes the full date span (state.range) the timeline should draw,
  // based on every project's own dates, leaf task's start/end and marker across ALL projects (not just the
  // current view, so switching projects doesn't jitter the horizontal
  // scale). Pads 14 days before the earliest start and 21 days after the
  // latest end for breathing room, and falls back to a window around today
  // when there is nothing dated at all. Must be re-run whenever pxPerDay (zoom)
  // or the task set changes, since totalWidth depends on both.
  function computeRange() {
    var mn = null, mx = null;
    tasks.filter(function (t) { return isLeaf(t.id); }).forEach(function (t) {
      var s = taskStartDate(t), e = taskEndDate(t);
      if (mn === null || s < mn) mn = s;
      if (mx === null || e > mx) mx = e;
    });
    projects.forEach(function (p) {
      var own = projectOwnDates(p);
      if (!own) return;
      if (mn === null || own.start < mn) mn = own.start;
      if (mx === null || own.end > mx) mx = own.end;
    });
    markers.forEach(function (m) {
      var d = parseDate(m.on_date);
      if (mn === null || d < mn) mn = d;
      if (mx === null || d > mx) mx = d;
    });
    if (mn === null) { mn = addDays(TODAY, -14); mx = addDays(TODAY, 14); }
    mn = addDays(mn, -14);
    mx = addDays(mx, 21);
    var totalDays = dayDiff(mn, mx);
    // fit = where all of it just fits in the pane. You can zoom out to a quarter
    // of that, but not so far that quarters have no room for their names.
    var paneWidth = Math.max(document.getElementById('board-timeline-scroll').clientWidth - 1, 100);
    var fit = Math.min(paneWidth / totalDays, MAX_ZOOM);
    var least = Math.min(fit, Math.max(fit / 4, 0.27));
    state.pxPerDay = state.zoomFit ? fit : Math.max(state.pxPerDay, least);
    // Zoomed out past fitting, the pane fills up with more time on both sides.
    var spare = Math.ceil(paneWidth / state.pxPerDay - totalDays - 0.001);
    if (spare > 0) {
      mn = addDays(mn, -Math.floor(spare / 2));
      mx = addDays(mx, Math.ceil(spare / 2));
    }
    state.range = { start: mn, end: mx, totalWidth: Math.max(totalDays * state.pxPerDay, paneWidth), fitZoom: fit, minZoom: least };
  }
  // Pixel x-offset of date d within the timeline, relative to state.range.start.
  function xFor(d) { return dayDiff(state.range.start, d) * state.pxPerDay; }

  /* ============ filtering ============ */
  // Whether a search/status filter is currently narrowing the row set (as
  // opposed to just showing everything).
  function activeFilter() {
    return state.search.trim() !== '' || state.statusFilter !== 'all';
  }
  // Whether a single task matches the active search text (name or assignee,
  // case-insensitive substring) AND the active status chip (compared against
  // its *rolled-up* status, so a summary task matches a status filter based
  // on its worst-case descendant, not a status field it doesn't really have).
  function taskMatches(t) {
    var q = state.search.trim().toLowerCase();
    var assigneeName = t.assignee_name || '';
    var textOk = !q || t.name.toLowerCase().indexOf(q) > -1 || assigneeName.toLowerCase().indexOf(q) > -1;
    var statusOk = state.statusFilter === 'all' || taskStatusRollup(t.id) === state.statusFilter;
    return textOk && statusOk;
  }
  // Whether a marker matches the active search text (its name or type). Markers
  // have no status, so a status filter never matches one.
  function markerMatches(m) {
    var q = state.search.trim().toLowerCase();
    if (!q || state.statusFilter !== 'all') return false;
    return (m.description || '').toLowerCase().indexOf(q) > -1 || MARKER_TYPES[m.marker_type].label.toLowerCase().indexOf(q) > -1;
  }
  // Whether a project's own name/owner matches the active search text
  // (status chip filtering doesn't apply to the project row itself, only tasks).
  function projectMatches(p) {
    var q = state.search.trim().toLowerCase();
    if (!q) return true;
    return p.name.toLowerCase().indexOf(q) > -1 || (p.owner_name || '').toLowerCase().indexOf(q) > -1;
  }

  /* ============ critical path ============ */
  // Computes the critical path for project pid: the chain of tasks that
  // directly determines the project's overall finish date. This is a
  // simplified backward walk, not a full CPM (critical-path-method) slack
  // calculation:
  //   1. Find the project's overall finish date (the latest rolled-up end
  //      date among its tasks).
  //   2. Pick whichever task(s) actually finish on that date as the start of
  //      the walk — preferring the one with the most predecessors (a proxy
  //      for "most likely to be the true driver" when several tasks tie on
  //      end date).
  //   3. Repeatedly step backward to each current task's predecessor (via
  //      dependsOnIndex) that itself finishes latest — i.e. the predecessor
  //      most likely to be *why* the current task couldn't start sooner —
  //      recording each hop as a critical edge, until a task has no
  //      predecessors or the 200-step guard trips (cycle/bad-data safety net).
  // Returns { taskIds: {id: true}, edges: {"predId>succId": true} } used by
  // renderTimeline to bold the critical bars/arrows.
  function computeCriticalPath(pid) {
    var pt = tasks.filter(function (t) { return t.project === pid; });
    var result = { taskIds: {}, edges: {} };
    if (pt.length === 0) return result;
    var finish = pt.reduce(function (mx, t) { var e = taskRange(t.id).end; return e > mx ? e : mx; }, taskRange(pt[0].id).end);
    var candidates = pt.filter(function (t) { return taskRange(t.id).end.getTime() === finish.getTime(); });
    candidates.sort(function (a, b) { return (dependsOnIndex[b.id] || []).length - (dependsOnIndex[a.id] || []).length; });
    var current = candidates[0];
    if (!current) return result;
    result.taskIds[current.id] = true;
    var guard = 0;
    while (current && (dependsOnIndex[current.id] || []).length && guard < 200) { // 200-step cap guards against a dependency cycle
      guard++;
      var preds = (dependsOnIndex[current.id] || []).map(function (id) { return taskById[id]; }).filter(Boolean);
      if (preds.length === 0) break;
      preds.sort(function (a, b) { return taskRange(b.id).end - taskRange(a.id).end; });
      var next = preds[0];
      result.edges[next.id + '>' + current.id] = true;
      result.taskIds[next.id] = true;
      current = next;
    }
    return result;
  }

  /* ============ derived rows ============ */
  function topLevelTasks(pid) { return tasks.filter(function (t) { return t.project === pid && !t.parent; }); }
  // The dates entered on the project itself, or null if it has none.
  function projectOwnDates(p) {
    return p.start_date && p.end_date ? { start: parseDate(p.start_date), end: parseDate(p.end_date) } : null;
  }
  // The span of a project's tasks, or null if it has none.
  function projectTasksDates(pid) {
    return topLevelTasks(pid).reduce(function (span, t) { return joinDates(span, taskRange(t.id)); }, null);
  }
  function joinDates(a, b) {
    if (!a || !b) return a || b;
    return { start: a.start < b.start ? a.start : b.start, end: a.end > b.end ? a.end : b.end };
  }
  // Where a project's bar goes: its own dates, else its tasks' span, else null.
  function projectDates(p) { return projectOwnDates(p) || projectTasksDates(p.id); }
  // The dates that would cover `own` and all the project's tasks, or null if
  // `own` already does (or there's nothing to compare).
  function stretchedDates(own, pid) {
    var span = projectTasksDates(pid);
    if (!own || !span || (span.start >= own.start && span.end <= own.end)) return null;
    return joinDates(own, span);
  }
  // Leaf-level at-risk count/total for a project (the "X / Y at risk" stat).
  function projectStats(pid) {
    var leaves = tasks.filter(function (t) { return t.project === pid && isLeaf(t.id); });
    return { atrisk: leaves.filter(function (t) { return t.status === 'at_risk'; }).length, total: leaves.length };
  }
  function projectBudget(pid) { return totalBudget(projectMoney(pid)); }

  // Whether any descendant (at any depth) of taskId, or any marker on it or
  // them, matches the active filter — used so that filtering keeps a parent row visible (and
  // auto-expanded) whenever a nested child matches, even if the parent
  // itself doesn't.
  function hasMatchingDescendant(taskId) {
    return (markersByTask[taskId] || []).some(markerMatches) || childrenOf(taskId).some(function (c) {
      return taskMatches(c) || hasMatchingDescendant(c.id);
    });
  }

  // Recursively appends visible task rows (in tree order) under parentTaskId
  // within `project` to `rows`. Row visibility/expansion depends on whether a
  // filter is active:
  //  - No filter: a task is shown if its parent is shown, and its children
  //    are shown only if the task is manually expanded (state.expanded).
  //  - Filtering: a task is shown if it matches OR any descendant matches
  //    (so matches stay reachable through non-matching ancestors), and in
  //    that case its subtree is force-expanded regardless of manual
  //    collapse state, so every match is immediately visible without the
  //    user having to hand-expand each ancestor.
  function pushTaskRows(rows, parentTaskId, project, depth, filtering) {
    childrenOf(parentTaskId).filter(function (t) { return t.project === project.id; }).forEach(function (t) {
      var selfMatches = !filtering || taskMatches(t);
      var subtreeMatches = filtering && hasMatchingDescendant(t.id);
      if (filtering && !selfMatches && !subtreeMatches) return;
      var hasKids = !isLeaf(t.id);
      var taskMarkers = markersByTask[t.id] || [];
      // Markers sit directly under their task whenever it's visible, whether or
      // not its subtasks are expanded. These rows are for the left-hand list:
      // on the timeline a marker is drawn on its task's bar (see renderTimeline).
      var shown = filtering ? taskMarkers.filter(markerMatches) : taskMarkers;
      rows.push({ type: 'task', task: t, project: project, depth: depth, hasChildren: hasKids });
      shown.slice().sort(markerDateCompare).forEach(function (m) {
        rows.push({ type: 'marker', marker: m, task: t, project: project, depth: depth + 1 });
      });
      if (hasKids && (state.expanded[t.id] || (filtering && subtreeMatches))) {
        pushTaskRows(rows, t.id, project, depth + 1, filtering);
      }
    });
  }

  // Builds the flat list of rows to render this pass (one entry per visible
  // project/task row, in display order) — the single source of truth every
  // other render* function consumes. Applies the same "show if self or a
  // descendant matches, force-expand when filtering" logic as pushTaskRows,
  // but one level up for project rows: a project row is hidden entirely when
  // filtering if none of its tasks or markers match AND its own name/owner doesn't
  // match the search text (status-chip filters never match a project row
  // directly, hence the `state.statusFilter === 'all'` check on selfMatch).
  function buildRows() {
    var rows = [];
    var filtering = activeFilter();
    var inPortfolio = state.view === 'portfolio';
    lastSections = [];
    if (!inPortfolio) {
      projects.forEach(function (p) { if (p.id === state.view) addProject(p); });
      return rows;
    }
    SECTIONS.forEach(function (section) {
      var start = rows.length;
      projects.forEach(function (p) { if (sectionOf(p) === section) addProject(p); });
      var empty = rows.length === start;
      // An empty one is only there to drag projects into.
      if (empty && (!section.key || filtering || viewOnly)) return;
      while (rows.length < start + 2) rows.push({ type: 'spacer', empty: empty && rows.length === start }); // room for its name
      for (var i = start; i < rows.length; i++) rows[i].section = section;
      rows[rows.length - 1].sectionEnd = true;
      lastSections.push({ section: section, start: start, end: rows.length });
    });
    return rows;

    function addProject(p) {
      var ownMarkers = markersByProject[p.id] || [];
      if (filtering) ownMarkers = ownMarkers.filter(markerMatches);
      var hasMatch = filtering && (ownMarkers.length > 0 || topLevelTasks(p.id).some(function (t) { return taskMatches(t) || hasMatchingDescendant(t.id); }));
      if (inPortfolio && filtering && !hasMatch && !(state.statusFilter === 'all' && projectMatches(p))) return;
      rows.push({ type: 'project', project: p });
      if (!state.expanded['p' + p.id] && !hasMatch) return;
      ownMarkers.slice().sort(markerDateCompare).forEach(function (m) {
        rows.push({ type: 'marker', marker: m, project: p, depth: 0 });
      });
      pushTaskRows(rows, null, p, 0, filtering);
    }
  }

  /* ============ rendering ============ */
  // Full re-render entry point: rebuilds the row list from current state,
  // then redraws every panel from it. There's no incremental/diffed DOM
  // update — each of these render* calls clears and rebuilds its target
  // element's innerHTML from scratch, which is simple and fast enough at
  // this app's scale. Call this (not the individual render* functions)
  // after any state or data mutation.
  function render() {
    renderCrumbsAndAdd();
    renderFilterBar();
    renderStats();
    renderHeader();
    renderCollapseLevelControl();
    var rows = buildRows();
    lastRows = rows;
    document.getElementById('board-app').classList.toggle('has-sections', sectionsShown());
    var markerNumbers = computeMarkerNumbers();
    renderLabels(rows);
    renderTimeline(rows, markerNumbers);
    renderObligatedTrack();
    renderMarkersPanel(markerNumbers);
    syncHeaderScroll();
  }

  // Every separate piece of money in the current view with the day it starts:
  // each task's or project's own amount, less what's already counted under it.
  function datedMoney() {
    var found = [];
    function add(own, below, dates) {
      var rest = cents(own.amount - allMoney(below));
      if (rest > 0 && dates) found.push({ amount: rest, type: own.type, start: dates.start });
    }
    projects.forEach(function (p) {
      if (state.view !== 'portfolio' && p.id !== state.view) return;
      add(ownFunding('project', p.id), projectTasksMoney(p.id), projectDates(p));
      tasks.forEach(function (t) { if (t.project === p.id) add(ownFunding('task', t.id), subtaskMoney(t.id), taskRange(t.id)); });
      if (moneyDraft && moneyDraft.key === 'new' && moneyDraft.project === p.id) add(moneyDraft, noMoney(), moneyDraft.dates);
    });
    return found;
  }
  // What everything in the current view adds up to.
  function viewMoney() {
    if (state.view !== 'portfolio') return projectMoney(state.view);
    return projects.reduce(function (sum, p) { return addMoney(sum, projectMoney(p.id)); }, noMoney());
  }
  // The strip under the timeline: for each fiscal quarter, everything obligated
  // from the start through the end of it, as a share of the whole total budget
  // (obligated + allocated). Money is obligated all at once, on the day its task or
  // project starts.
  function renderObligatedTrack() {
    var inner = document.getElementById('board-track-inner');
    inner.style.width = state.range.totalWidth + 'px';
    inner.innerHTML = '';
    var pieces = datedMoney().filter(function (m) { return m.type === 'obligated'; });
    var total = totalBudget(viewMoney());
    getQuarterSegments(state.range.start, state.range.end).forEach(function (seg) {
      var obligated = cents(pieces.reduce(function (sum, m) {
        return dayDiff(m.start, seg.end) > 0 ? sum + m.amount : sum; // seg.end is the next quarter's first day
      }, 0));
      var share = total > 0 ? obligated / total : 0;
      // Only exactly none or all of it reads as 0% or 100%.
      var pct = share > 0 && share < 0.01 ? '<1%' : (share < 1 ? Math.min(Math.round(share * 100), 99) : 100) + '%';
      var name = 'Q' + seg.q + ' FY' + String(seg.fy).slice(-2);
      var cell = document.createElement('div');
      cell.className = 'board-track-q';
      cell.style.left = xFor(seg.start) + 'px'; cell.style.width = (xFor(seg.end) - xFor(seg.start)) + 'px';
      cell.title = name + ': ' + (total > 0 ? pct + ' obligated by the end of the quarter\n' + fmtBudget(obligated) + ' of ' + fmtBudget(total) + ' total budget' : 'no budget');
      var fill = document.createElement('div'); fill.className = 'fill'; fill.style.width = share * 100 + '%';
      cell.appendChild(fill);
      var text = document.createElement('span'); text.className = 'text';
      var strong = document.createElement('b'); strong.textContent = total > 0 ? pct : '—';
      text.appendChild(strong);
      // Leave out what there's no room for; the tooltip has it all.
      var width = parseFloat(cell.style.width);
      if (width >= 105) text.appendChild(document.createTextNode(' ' + name));
      if (width >= 45) cell.appendChild(text);
      inner.appendChild(cell);
    });
  }

  // The task a marker is on, or else its project.
  function markerOwner(m) { return m.task ? taskById[m.task] : projectById[m.project]; }
  // Markers in the current view: every project's, or just the open one's.
  function markersInView() {
    return markers.filter(function (m) {
      return markerOwner(m) && (state.view === 'portfolio' || m.project === state.view);
    });
  }

  // Numbers each milestone/key-event/decision-point independently within its own
  // type, in date order, scoped to the current view — shared by the timeline
  // overlay markers and the right-side panel so the same marker shows the same
  // number in both places.
  function computeMarkerNumbers() {
    var byType = {};
    markersInView().forEach(function (m) {
      byType[m.marker_type] = byType[m.marker_type] || [];
      byType[m.marker_type].push(m);
    });
    var numbers = {};
    Object.keys(byType).forEach(function (type) {
      byType[type].sort(function (a, b) {
        if (a.on_date !== b.on_date) return a.on_date < b.on_date ? -1 : 1;
        return a.id - b.id;
      });
      byType[type].forEach(function (m, i) { numbers[m.id] = i + 1; });
    });
    return numbers;
  }

  // Renders the breadcrumb trail and the top-right "+ Add" / "Edit project"
  // buttons for the current view, and reflects the view in the URL. Uses
  // history.replaceState (not pushState / a real route change) because this
  // is a single-page board with no server-rendered routes to navigate to —
  // switching views is a pure client-side state change, so we only want the
  // URL bar/reload/share-link to reflect the current view without adding a
  // browser-history entry for every project the user clicks into.
  function renderCrumbsAndAdd() {
    var crumbs = document.getElementById('board-crumbs');
    var addBtn = document.getElementById('board-add-btn');
    var editBtn = document.getElementById('board-edit-project-btn');
    if (state.view === 'portfolio') {
      crumbs.innerHTML = '<span class="current">All Projects</span>';
      addBtn.textContent = '+ Add Project';
      addBtn.style.display = '';
      addBtn.onclick = function () { openProjectDrawer(null); };
      editBtn.style.display = 'none';
      if (!viewOnly) history.replaceState(null, '', location.pathname); // not allowed for a file on disk
    } else {
      var p = projectById[state.view];
      if (!p) { state.view = 'portfolio'; return renderCrumbsAndAdd(); }
      crumbs.innerHTML = '';
      if (!viewOnly || !window.BOARD_INITIAL_PROJECT_ID) { // else the file has only this project
        var back = document.createElement('button');
        back.textContent = 'All Projects';
        back.onclick = function () { state.view = 'portfolio'; render(); };
        crumbs.appendChild(back);
        var sep = document.createElement('span'); sep.textContent = '/'; crumbs.appendChild(sep);
      }
      var cur = document.createElement('span'); cur.className = 'current'; cur.textContent = p.name;
      crumbs.appendChild(cur);
      addBtn.textContent = '+ Add Task';
      addBtn.style.display = canEdit[p.id] ? '' : 'none';
      addBtn.onclick = function () { openTaskDrawer(null, p.id); };
      editBtn.style.display = canEdit[p.id] ? '' : 'none';
      editBtn.onclick = function () { openProjectDrawer(p.id); };
      if (!viewOnly) history.replaceState(null, '', location.pathname + '?project=' + p.id);
    }
  }

  // Wires up (and syncs the displayed value of) the search box, status
  // chips, critical-path toggle, export/import links, zoom controls, and
  // snapshot button. Re-runs every render() so the DOM always reflects
  // current state and every control's src/href/onclick is freshly bound to
  // this render's closures.
  function renderFilterBar() {
    var si = document.getElementById('board-search');
    if (si.value !== state.search) si.value = state.search;
    si.oninput = function () { state.search = si.value; render(); };

    var chipsEl = document.getElementById('board-status-chips');
    var opts = [['all', 'All'], ['on_track', 'On track'], ['at_risk', 'At risk'], ['complete', 'Complete']];
    chipsEl.innerHTML = '';
    opts.forEach(function (o) {
      var c = document.createElement('div');
      c.className = 'board-chip' + (state.statusFilter === o[0] ? ' active ' + o[0] : '');
      c.textContent = o[1];
      c.onclick = function () { state.statusFilter = o[0]; render(); };
      chipsEl.appendChild(c);
    });

    var critBtn = document.getElementById('board-critical-btn');
    critBtn.classList.toggle('active', state.showCritical && state.view !== 'portfolio');
    critBtn.disabled = (state.view === 'portfolio');
    critBtn.style.opacity = critBtn.disabled ? '0.4' : '1';
    critBtn.title = state.view === 'portfolio' ? 'Open a project to see its critical path' : 'Highlight the chain of tasks driving this project\'s finish date';
    critBtn.onclick = function () { state.showCritical = !state.showCritical; render(); };

    if (!viewOnly) bindExportLinks();

    var zoomSlider = document.getElementById('board-zoom-slider');
    // Logarithmic, so that moving it any distance zooms by the same factor.
    zoomSlider.min = Math.log(state.range.minZoom);
    zoomSlider.max = Math.log(MAX_ZOOM);
    zoomSlider.step = 'any';
    zoomSlider.value = Math.log(state.pxPerDay);
    zoomSlider.title = state.zoomFit ? 'Everything fits' : '';
    zoomSlider.oninput = function () { zoomTo(Math.exp(parseFloat(zoomSlider.value))); };
    document.getElementById('board-zoom-in').onclick = function () { zoomStep(1.25); };
    document.getElementById('board-zoom-out').onclick = function () { zoomStep(1 / 1.25); };

    document.getElementById('board-snapshot-btn').onclick = takeSnapshot;
  }

  // Points the export buttons at the current view.
  function bindExportLinks() {
    var exportLink = document.getElementById('board-export-csv');
    var exportJsonLink = document.getElementById('board-export-json');
    var exportHtmlLink = document.getElementById('board-export-html');
    if (state.view === 'portfolio') {
      exportLink.href = window.BOARD_EXPORT_PORTFOLIO_CSV_URL;
      exportJsonLink.href = window.BOARD_EXPORT_PORTFOLIO_JSON_URL;
      exportHtmlLink.href = window.BOARD_EXPORT_PORTFOLIO_HTML_URL;
    } else {
      exportLink.href = window.BOARD_EXPORT_PROJECT_CSV_TEMPLATE.replace('/0/', '/' + state.view + '/');
      exportJsonLink.href = window.BOARD_EXPORT_PROJECT_JSON_TEMPLATE.replace('/0/', '/' + state.view + '/');
      exportHtmlLink.href = window.BOARD_EXPORT_PROJECT_HTML_TEMPLATE.replace('/0/', '/' + state.view + '/');
    }
    [exportLink, exportJsonLink, exportHtmlLink].forEach(function (link) {
      link.onclick = function (e) {
        e.preventDefault();
        exportWhenSaved(link.href);
      };
    });
  }
  // Clicking an export can itself save an open form, so this waits for that to
  // finish; the file would otherwise miss the latest changes.
  function exportWhenSaved(url) {
    setTimeout(function () {
      if (savesRunning > 0) exportWhenSaved(url);
      else location.href = url;
    }, 50);
  }

  // Changes the horizontal zoom (pixels per day), within the limits of
  // computeRange, keeping the day in the middle of the pane in the middle. Close
  // to where everything just fits, it snaps to that.
  function zoomTo(px) {
    var fit = state.range.fitZoom;
    state.zoomFit = Math.abs(px / fit - 1) < 0.04;
    var ts = document.getElementById('board-timeline-scroll');
    var start = state.range.start;
    var centerDay = (ts.scrollLeft + ts.clientWidth / 2) / state.pxPerDay; // counted from `start`
    state.pxPerDay = Math.min(MAX_ZOOM, px);
    computeRange();
    render();
    centerDay += dayDiff(state.range.start, start); // the range may start on another day now
    ts.scrollLeft = Math.max(0, centerDay * state.pxPerDay - ts.clientWidth / 2);
  }
  // The + and - buttons: these stop at where everything fits on their way past it.
  function zoomStep(factor) {
    var fit = state.range.fitZoom, px = state.pxPerDay * factor;
    var passing = !state.zoomFit && (state.pxPerDay - fit) * (px - fit) < 0;
    zoomTo(passing ? fit : px);
  }

  // The pane changes width with the window and when a form opens or closes. Redraws
  // if that changes the zoom or the dates shown, i.e. when everything fits.
  function onPaneResize() {
    if (!state.range) return; // nothing loaded yet
    var before = state.pxPerDay, widthBefore = state.range.totalWidth;
    computeRange();
    if (state.pxPerDay !== before || state.range.totalWidth !== widthBefore) render();
    else document.getElementById('board-zoom-slider').min = Math.log(state.range.minZoom);
  }

  // Renders the stat strip (money, at-risk counts etc.) and legend
  // for the current view — portfolio-wide totals or a single project's stats.
  function renderStats() {
    var el = document.getElementById('board-stat-strip');
    var filtering = activeFilter();
    var over = viewOnly ? [] : fundingWarnings(state.view === 'portfolio' ? null : state.view);
    if (state.view === 'portfolio') {
      var leafAll = tasks.filter(function (t) { return isLeaf(t.id); });
      var atRisk = leafAll.filter(function (t) { return t.status === 'at_risk'; }).length;
      var doneish = leafAll.filter(function (t) { return t.status === 'complete'; }).length;
      el.innerHTML =
        stat(projects.length, 'Projects') +
        stat(atRisk, 'Tasks at risk') +
        stat(doneish + ' / ' + leafAll.length, 'Tasks complete') +
        (filtering ? stat(tasks.filter(taskMatches).length + ' / ' + tasks.length, 'Matching filter') : '') +
        legendHTML() +
        moneyHTML(viewMoney(), over.length);
    } else {
      var p = projectById[state.view];
      if (!p) { el.innerHTML = ''; return; }
      var pt = tasks.filter(function (t) { return t.project === p.id; });
      var s = projectStats(p.id);
      el.innerHTML =
        stat(p.owner_name || '—', 'Owner') +
        stat(s.atrisk + ' / ' + s.total, 'At risk') +
        (filtering ? stat(pt.filter(taskMatches).length + ' / ' + pt.length, 'Matching filter') : '') +
        legendHTML() +
        moneyHTML(viewMoney(), over.length);
    }
    var rollUpAll = document.getElementById('board-roll-up-all');
    if (rollUpAll) rollUpAll.onclick = function () { openRollUpPopup(over, rollUpAll.getBoundingClientRect()); };
  }
  // Money trackers, laid out as the sum they are: obligated + allocated = total
  // budget (the headline), then + unfunded = total with unfunded on a second row,
  // lined up under allocated and total budget. Leveraged money is in neither, so it's
  // by itself on a third row. The swatches double as the key to
  // the bar styles. Whole dollars, so the figures visibly add up.
  function moneyHTML(money, overCount) {
    function part(kind) {
      return '<div class="board-stat"><div class="n mono">' + fmtBudget(money[kind]) + '</div><div class="l">' +
        '<span class="funding-swatch"><span class="funding ' + kind + '"></span></span>' + FUNDING_LABEL[kind] + '</div></div>';
    }
    function op(symbol) { return '<span class="op">' + symbol + '</span>'; }
    var total = totalBudget(money);
    return '<div class="board-money"><div class="sum">' + part('obligated') + op('+') + part('allocated') + op('=') +
      '<div class="headline">' + stat(fmtBudget(total), 'Total budget') + '</div>' +
      '<span></span>' + op('+') + part('unfunded') + op('=') + stat(fmtBudget(total + money.unfunded), 'Total with unfunded') +
      '<span></span><span></span>' + part('leveraged') + '<span></span><span class="note">Not in the totals</span></div>' +
      (moneyDraft ? '<span class="unsaved">Not saved yet</span>' : '') +
      (overCount ? '<button type="button" class="roll-up-all" id="board-roll-up-all">⚠ ' + overCount + ' funding warning' + (overCount === 1 ? '' : 's') + ' · Roll up</button>' : '') + '</div>';
  }
  function stat(n, l) { return '<div class="board-stat"><div class="n mono">' + n + '</div><div class="l">' + l + '</div></div>'; } // one number+label tile in the stat strip
  // Legend HTML for the stat strip: status color key + marker symbol key,
  // plus a critical-path entry only when that highlight is actually active,
  // and on a line of its own what the bars look like for each type of funding.
  function legendHTML() {
    var crit = (state.showCritical && state.view !== 'portfolio') ?
      '<span class="item"><span class="board-dot" style="background:var(--critical)"></span>Critical path</span>' : '';
    return '<div class="board-legend">' +
      '<span class="item"><span class="board-dot" style="background:var(--ontrack)"></span>On track</span>' +
      '<span class="item"><span class="board-dot" style="background:var(--risk)"></span>At risk</span>' +
      '<span class="item"><span class="board-dot" style="background:var(--complete)"></span>Complete</span>' +
      '<span class="item">' + MARKER_TYPES.milestone.symbol + ' Milestone</span>' +
      '<span class="item"><span style="color:' + MARKER_TYPES.key_event.color + '">' + MARKER_TYPES.key_event.symbol + '</span> Key event</span>' +
      '<span class="item"><span style="color:' + MARKER_TYPES.decision_point.color + '">' + MARKER_TYPES.decision_point.symbol + '</span> Decision point</span>' +
      '<span class="item"><span style="color:' + MARKER_TYPES.demonstration.color + '">' + MARKER_TYPES.demonstration.symbol + '</span> Demonstration</span>' +
      crit +
      '<div class="kinds"><span>Funding on the bars:</span>' + ['obligated', 'allocated', 'unfunded', 'leveraged'].map(function (kind) {
        return '<span class="item"><span class="funding-swatch"><span class="funding ' + kind + '"></span></span>' + FUNDING_LABEL[kind] + '</span>';
      }).join('') + '</div>' +
      '</div>';
  }

  function markerDateCompare(a, b) { return a.on_date < b.on_date ? -1 : (a.on_date > b.on_date ? 1 : 0); } // ISO "YYYY-MM-DD" strings sort correctly lexically

  // Renders the right-hand markers panel: every milestone/key-event/
  // decision-point marker in scope (current project, or everything in
  // portfolio view), either as one flat date-sorted list or grouped by type,
  // per state.markerSort. Shares markerNumbers with renderTimeline so a
  // marker's badge number matches between the timeline and its panel card.
  function renderMarkersPanel(markerNumbers) {
    var list = document.getElementById('board-markers-list');
    if (!list) return;
    var sortSelect = document.getElementById('board-markers-sort');
    if (sortSelect) {
      if (sortSelect.value !== state.markerSort) sortSelect.value = state.markerSort;
      sortSelect.onchange = function () { state.markerSort = sortSelect.value; renderMarkersPanel(markerNumbers); };
    }
    var items = markersInView();

    list.innerHTML = '';
    if (!items.length) {
      var empty = document.createElement('div');
      empty.className = 'board-markers-empty';
      empty.textContent = 'No milestones, key events, decision points, or demonstrations yet.';
      list.appendChild(empty);
      return;
    }

    function buildCard(m) {
      var markerDef = MARKER_TYPES[m.marker_type];
      var card = document.createElement('div');
      card.className = 'board-marker-card' + (m.id === focusedMarkerId ? ' focused' : '');
      card.dataset.markerId = m.id;
      var sym = document.createElement('div'); sym.className = 'symbol';
      sym.style.color = markerDef.color || projectColor(projectById[m.project]);
      sym.textContent = markerDef.symbol;
      card.appendChild(sym);
      var meta = document.createElement('div'); meta.className = 'meta';
      var title = document.createElement('div'); title.className = 'title';
      title.textContent = markerDef.label + ' ' + markerNumbers[m.id] + ' — ' + markerOwner(m).name;
      meta.appendChild(title);
      var sub = document.createElement('div'); sub.className = 'sub';
      sub.textContent = fmtShort(parseDate(m.on_date));
      meta.appendChild(sub);
      if (m.description) {
        var desc = document.createElement('div'); desc.className = 'desc';
        desc.textContent = m.description;
        meta.appendChild(desc);
      }
      card.appendChild(meta);
      card.onclick = function () { var at = card.getBoundingClientRect(); focusMarker(m.id); openMarkerPopup(m, at); };
      return card;
    }

    if (state.markerSort === 'type') {
      Object.keys(MARKER_TYPES).forEach(function (type) {
        var group = items.filter(function (m) { return m.marker_type === type; }).sort(markerDateCompare);
        if (!group.length) return;
        var groupHead = document.createElement('div'); groupHead.className = 'board-markers-group-head';
        groupHead.textContent = MARKER_TYPES[type].label + 's';
        list.appendChild(groupHead);
        group.forEach(function (m) { list.appendChild(buildCard(m)); });
      });
    } else {
      items.slice().sort(markerDateCompare).forEach(function (m) { list.appendChild(buildCard(m)); });
    }
  }

  // Renders the timeline header: fiscal-year bands, fiscal-quarter bands,
  // and (when zoomed in enough — pxPerDay >= 10, else month labels would be
  // too cramped to read) month bands, each clipped to state.range.
  function renderHeader() {
    var inner = document.getElementById('board-tl-head-inner');
    inner.style.width = state.range.totalWidth + 'px';
    inner.innerHTML = '';
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    getFYSegments(state.range.start, state.range.end).forEach(function (seg) {
      var band = document.createElement('div');
      band.className = 'board-fy-band';
      band.style.left = xFor(seg.start) + 'px';
      band.style.width = (xFor(seg.end) - xFor(seg.start)) + 'px';
      if (parseFloat(band.style.width) >= 34) band.textContent = 'FY' + String(seg.fy).slice(-2); // else no room
      inner.appendChild(band);
    });

    getQuarterSegments(state.range.start, state.range.end).forEach(function (seg) {
      var band = document.createElement('div');
      band.className = 'board-q-band';
      band.style.left = xFor(seg.start) + 'px';
      band.style.width = (xFor(seg.end) - xFor(seg.start)) + 'px';
      if (parseFloat(band.style.width) >= 24) band.textContent = 'Q' + seg.q;
      inner.appendChild(band);
    });

    if (state.pxPerDay >= 10) {
      var d = new Date(Date.UTC(state.range.start.getUTCFullYear(), state.range.start.getUTCMonth(), 1));
      while (d < state.range.end) {
        var next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
        var segStart = d < state.range.start ? state.range.start : d;
        var segEnd = next > state.range.end ? state.range.end : next;
        var band = document.createElement('div');
        band.className = 'board-month-band';
        band.style.left = xFor(segStart) + 'px';
        band.style.width = (xFor(segEnd) - xFor(segStart)) + 'px';
        band.textContent = months[d.getUTCMonth()] + " '" + String(d.getUTCFullYear()).slice(2);
        inner.appendChild(band);
        d = next;
      }
    }
  }

  // Renders the left-hand label column (project/task names, chevrons,
  // swatches, budget badges) from `rows`, absolutely positioning each row by
  // index * ROW_H so it lines up with the corresponding timeline row drawn
  // by renderTimeline from the same `rows` array.
  function renderLabels(rows) {
    var inner = document.getElementById('board-label-inner');
    inner.style.height = contentHeight(rows) + 'px';
    var restoreMoneyField = rememberMoneyField(inner);
    inner.innerHTML = '';
    var markerNumbers = computeMarkerNumbers();
    rows.forEach(function (r, i) {
      var row = document.createElement('div');
      var focused = (r.type === 'task' && r.task.id === focusedTaskId) || (r.type === 'marker' && r.marker.id === focusedMarkerId);
      row.className = 'board-row-label ' + r.type + (focused ? ' focused' : '') + (r.sectionEnd ? ' section-end' : '');
      row.style.top = (i * ROW_H) + 'px'; row.style.height = ROW_H + 'px';
      if (r.type === 'task') row.dataset.taskId = r.task.id;
      if (r.type === 'spacer') {
        if (r.empty) row.textContent = 'No projects yet. Drag one here.';
      } else if (r.type === 'project') {
        if (canReorder()) {
          row.classList.add('movable');
          row.dataset.projectId = r.project.id;
          row.appendChild(projectGrip(r.project));
        }
        var chev = document.createElement('span');
        chev.className = 'chev' + (state.expanded['p' + r.project.id] ? ' expanded' : '');
        chev.textContent = '▸';
        chev.onclick = function (e) { e.stopPropagation(); state.expanded['p' + r.project.id] = !state.expanded['p' + r.project.id]; state.collapseLevel = null; render(); }; // null = manual override, no longer tracks a dropdown level
        row.appendChild(chev);
        var sw = document.createElement('span'); sw.className = 'swatch'; sw.style.background = projectColor(r.project);
        row.appendChild(sw);
        var nm = document.createElement('span'); nm.className = 'name'; nm.textContent = nm.title = r.project.name;
        row.appendChild(nm);
        var overInProject = viewOnly ? [] : fundingWarnings(r.project.id); // warnings are for whoever can fix them
        if (overInProject.length) row.appendChild(overBadge('⚠', 'Tasks add up to more than the funding of: ' + overInProject.map(function (w) { return w.name; }).join(', ') + '. Click to roll up.', function (at) { openRollUpPopup(overInProject, at); }));
        var stretched = stretchedDates(projectOwnDates(r.project), r.project.id);
        if (stretched && !viewOnly) row.appendChild(overBadge('⚠ dates', 'Tasks run outside this project\'s dates. Click to stretch them to fit.', function (at) { openStretchPopup(r.project, stretched, at); }));
        var bd = document.createElement('span'); bd.className = 'badge'; bd.textContent = fmtBudgetM(projectBudget(r.project.id));
        row.appendChild(bd);
        if (canEdit[r.project.id]) {
          var edit = document.createElement('button');
          edit.type = 'button'; edit.className = 'edit-project'; edit.textContent = '✎';
          edit.title = 'Edit “' + r.project.name + '”'; edit.setAttribute('aria-label', edit.title);
          edit.onclick = function (e) { e.stopPropagation(); openProjectDrawer(r.project.id); };
          row.appendChild(edit);
          row.appendChild(addButton(r.project.name, function (at) { openAddPopup(null, r.project, at); }));
        }
        row.onclick = function () { clickProject(r.project.id); };
      } else if (r.type === 'marker') {
        var m = r.marker, def = MARKER_TYPES[m.marker_type];
        row.dataset.markerId = m.id;
        var indent = document.createElement('span');
        indent.style.width = (r.depth * 16 + 32) + 'px'; indent.style.flexShrink = '0'; // 32 = width of a task row's chevron
        row.appendChild(indent);
        var msym = document.createElement('span'); msym.className = 'marker-symbol'; msym.style.color = def.color; msym.textContent = def.symbol;
        row.appendChild(msym);
        var mname = document.createElement('span'); mname.className = 'name marker'; mname.textContent = m.description || def.label + ' ' + markerNumbers[m.id];
        row.appendChild(mname);
        var mdate = document.createElement('span'); mdate.className = 'badge'; mdate.textContent = fmtShort(parseDate(m.on_date));
        row.appendChild(mdate);
        row.title = def.label + ' ' + markerNumbers[m.id];
        row.onclick = function () { selectMarker(m, row); };
      } else {
        var depth = r.depth || 0;
        var depthSpacer = document.createElement('span');
        depthSpacer.style.width = (depth * 16) + 'px'; depthSpacer.style.flexShrink = '0';
        row.appendChild(depthSpacer);
        if (r.hasChildren) {
          var tchev = document.createElement('span');
          tchev.className = 'chev' + (state.expanded[r.task.id] ? ' expanded' : '');
          tchev.textContent = '▸';
          tchev.onclick = function (e) { e.stopPropagation(); state.expanded[r.task.id] = !state.expanded[r.task.id]; state.collapseLevel = null; render(); }; // same manual-override reset as the project chevron above
          row.appendChild(tchev);
        } else {
          var noChev = document.createElement('span'); noChev.style.width = '32px'; noChev.style.flexShrink = '0';
          row.appendChild(noChev);
        }
        var sw2 = document.createElement('span'); sw2.className = 'swatch'; sw2.style.background = taskColor(r.task);
        row.appendChild(sw2);
        var nm2 = document.createElement('span'); nm2.className = 'name task'; nm2.textContent = nm2.title = r.task.name;
        row.appendChild(nm2);
        var over = moneyOver(r.task.id);
        if (over > 0 && !viewOnly) row.appendChild(overBadge('⚠', 'Subtasks add up to ' + fmtBudget(over) + ' more than this task\'s funding of ' + fmtBudget(ownFunding('task', r.task.id).amount) + '. Click to roll up.', function (at) { openRollUpPopup([taskWarning(r.task)], at); }));
        row.appendChild(moneyFields(r.task, r.hasChildren, canEdit[r.project.id]));
        if (canEdit[r.project.id]) {
          row.appendChild(addButton(r.task.name, function (at) { openAddPopup(r.task, r.project, at); }));
        }
        row.onclick = function () { openTaskDrawer(r.task.id, r.project.id); };
      }
      inner.appendChild(row);
    });
    if (sectionsShown()) lastSections.forEach(function (s) {
      var height = (s.end - s.start) * ROW_H, length = Math.min(height - 4, 160);
      var strip = document.createElement('div'); strip.className = 'board-section'; strip.dataset.section = s.section.key;
      strip.style.top = (s.start * ROW_H) + 'px'; strip.style.height = height + 'px'; strip.style.background = s.section.color;
      var stick = document.createElement('div'); stick.className = 'stick'; stick.style.height = length + 'px';
      var text = document.createElement('div'); text.className = 'text'; text.textContent = s.section.label; text.style.width = length + 'px';
      stick.appendChild(text); strip.appendChild(stick); inner.appendChild(strip);
    });
    if (state.view === 'portfolio' && !viewOnly) {
      var addRow = document.createElement('div');
      addRow.className = 'board-add-project-row';
      addRow.style.top = (rows.length * ROW_H) + 'px'; addRow.style.height = ROW_H + 'px';
      fillAddProjectRow(addRow, false);
      inner.appendChild(addRow);
    }
    restoreMoneyField();
  }

  /* ---- reordering projects ---- */
  // Projects can be dragged up and down by their row, or by its grip on a touch
  // screen, where dragging the row scrolls. The arrow keys work on the grip too.
  // Dropping one in another section moves it to that section.
  function canReorder() { return !viewOnly && state.view === 'portfolio'; }
  // Whether to show the strip of sections. Without any, there's nothing to tell apart.
  function sectionsShown() { return lastSections.some(function (s) { return s.section.key; }); }
  // The projects shown in one of lastSections, as { project, start, end } with the
  // rows they and their tasks take up.
  function shownIn(s) {
    var found = [];
    for (var i = s.start; i < s.end; i++) {
      var r = lastRows[i];
      if (r.type === 'project') found.push({ project: r.project, start: i });
      if (r.type !== 'spacer') found[found.length - 1].end = i + 1;
    }
    return found;
  }
  function indexIn(shown, p) { return shown.map(function (x) { return x.project; }).indexOf(p); }
  function projectGrip(p) {
    var el = document.createElement('button');
    el.type = 'button'; el.className = 'grip';
    el.title = 'Drag to move, or use the up and down arrow keys';
    el.setAttribute('aria-label', 'Move “' + p.name + '”, ' + (projects.indexOf(p) + 1) + ' of ' + projects.length + ', in ' + sectionOf(p).label);
    el.onclick = function (e) { e.stopPropagation(); };
    el.onkeydown = function (e) {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      var step = e.key === 'ArrowUp' ? -1 : 1;
      lastSections.some(function (s, i) {
        var at = indexIn(shownIn(s), p) + step, next = lastSections[i + step];
        if (at - step === -1) return false; // not in this one
        if (at >= 0 && at < shownIn(s).length) moveProject(p, s, at);
        else if (next) moveProject(p, next, step < 0 ? shownIn(next).length : 0);
        return true;
      });
      var again = document.querySelector('.board-row-label[data-project-id="' + p.id + '"] .grip');
      if (again) again.focus();
    };
    return el;
  }
  // Makes a project number `at` (from 0) of those shown in `s`, one of lastSections.
  // A filter may be hiding others.
  function moveProject(p, s, at) {
    var shown = shownIn(s);
    if (indexIn(shown, p) === at) return;
    var others = shown.map(function (x) { return x.project; }).filter(function (x) { return x !== p; });
    projects.splice(projects.indexOf(p), 1);
    projects.splice(at < others.length ? projects.indexOf(others[at]) : others.length ? projects.indexOf(others[others.length - 1]) + 1 : projects.length, 0, p);
    if (p.section !== s.section.key) {
      p.section = s.section.key;
      movedSections[p.id] = true;
      syncOpenForm(formKey('project', p.id), { 'bf-section': p.section });
    }
    rebuildIndexes();
    render();
    saveProjectOrder();
  }
  var orderSaves = Promise.resolve(); // one at a time, so the last one wins
  var movedSections = {}; // ids of projects whose new section isn't saved yet
  function sendProjectOrder() {
    var sections = {};
    Object.keys(movedSections).forEach(function (id) { if (projectById[id]) sections[id] = projectById[id].section; });
    return Api.reorderProjects(projects.map(function (p) { return p.id; }), sections).then(function () {
      Object.keys(sections).forEach(function (id) { if (projectById[id] && projectById[id].section === sections[id]) delete movedSections[id]; });
    });
  }
  function saveProjectOrder() {
    var change = { order: true };
    orderSaves = orderSaves.then(sendProjectOrder).then(function () {
      dropFailed('project-order', change);
    }, function (err) {
      dropFailed('project-order', change); // an older order that also failed
      keepFailed('project-order', 'Project order', change, sendProjectOrder);
      showToast('Couldn\'t save the project order: ' + err.message);
    });
  }
  document.getElementById('board-label-inner').addEventListener('pointerdown', function (e) {
    var row = e.target.closest('.board-row-label.movable');
    if (!row || e.button !== 0 || !e.isPrimary) return;
    var grip = e.target.closest('.grip');
    if (!grip && (e.pointerType === 'touch' || e.target.closest('button, .chev'))) return;
    startProjectDrag(projectById[row.dataset.projectId], e);
  });
  function startProjectDrag(p, down) {
    var inner = document.getElementById('board-label-inner'), pane = document.getElementById('board-label-scroll');
    var line = document.createElement('div'); line.className = 'board-drop-line';
    var dragging = false, y = down.clientY, to = null, at = 0, frame = null;

    // Where it would go now: in the section under the pointer, before the first
    // project whose middle, including its tasks if they're showing, is below it.
    function update() {
      var pointer = (y - inner.getBoundingClientRect().top) / ROW_H; // in rows
      to = lastSections.filter(function (s) { return s.start <= pointer; }).pop() || lastSections[0];
      if (!to) return;
      var shown = shownIn(to), others = shown.filter(function (x) { return x.project !== p; });
      at = others.filter(function (x) { return (x.start + x.end) / 2 < pointer; }).length;
      var row = at < others.length ? others[at].start : shown.length ? shown[shown.length - 1].end : to.start;
      line.style.top = Math.max(row * ROW_H, 2) + 'px'; // 2 = not cut off at the top
      line.style.display = indexIn(shown, p) === at ? 'none' : '';
      Array.prototype.forEach.call(inner.querySelectorAll('.board-section'), function (el) {
        el.classList.toggle('target', el.dataset.section === to.section.key && to.section !== sectionOf(p));
      });
      // A save finishing can redraw the list, so these are put back each time.
      if (!line.isConnected) inner.appendChild(line);
      var own = inner.querySelector('[data-project-id="' + p.id + '"]');
      if (own) own.classList.add('dragging');
    }
    function step() { // scrolls while held near the top or bottom of the list
      var box = pane.getBoundingClientRect();
      if (y < box.top + 30) pane.scrollTop -= 8;
      else if (y > box.bottom - 30) pane.scrollTop += 8;
      update();
      frame = requestAnimationFrame(step);
    }
    function onMove(e) {
      if (e.pointerId !== down.pointerId) return;
      y = e.clientY;
      if (dragging || Math.abs(y - down.clientY) < 5) return; // until then it may be a click
      dragging = true;
      document.body.classList.add('board-dragging');
      step();
    }
    function finish(drop) {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel);
      document.removeEventListener('keydown', onKey, true);
      if (!dragging) return;
      cancelAnimationFrame(frame);
      update();
      document.body.classList.remove('board-dragging');
      line.remove();
      ['dragging', 'target'].forEach(function (name) {
        var el = inner.querySelector('.' + name);
        if (el) el.classList.remove(name);
      });
      if (drop && to && projectById[p.id]) moveProject(p, to, at);
    }
    function onUp(e) {
      if (e.pointerId !== down.pointerId) return;
      if (dragging) ignoreNextClick();
      y = e.clientY;
      finish(true);
    }
    function onCancel(e) { if (e.pointerId === down.pointerId) finish(false); }
    function onKey(e) {
      if (e.key !== 'Escape' || !dragging) return;
      e.preventDefault(); e.stopPropagation();
      finish(false);
      document.addEventListener('pointerup', ignoreNextClick, { once: true });
    }
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
    document.addEventListener('keydown', onKey, true);
  }
  // Letting go after a drag also counts as a click, which would open the project.
  function ignoreNextClick() {
    function ignore(e) { e.preventDefault(); e.stopPropagation(); }
    document.addEventListener('click', ignore, true);
    setTimeout(function () { document.removeEventListener('click', ignore, true); }, 0);
  }

  // Redrawing the list replaces its fields, and a save can redraw it while
  // someone is already typing in the next one. Returns a function that puts the
  // focus, text and caret back once the new fields are there.
  var redrawingLabels = false; // the old field's blur isn't the user leaving it
  function rememberMoneyField(inner) {
    var el = document.activeElement;
    if (!el || !el.dataset.moneyField || !inner.contains(el)) return function () {};
    var key = el.dataset.moneyField, isText = el.tagName === 'INPUT';
    var text = el.value, from = isText && el.selectionStart, to = isText && el.selectionEnd;
    var edited = isText && text !== el.defaultValue;
    redrawingLabels = true;
    return function () {
      redrawingLabels = false;
      var again = inner.querySelector('[data-money-field="' + key + '"]');
      if (!again) return;
      if (edited) again.value = text;
      again.focus({ preventScroll: true });
      if (edited) again.setSelectionRange(from, to);
    };
  }

  // A task's funding on its row: the amount and its type, each saved as soon as
  // it's changed. With no amount of its own, a task with subtasks shows what
  // they add up to in grey. While its money is all in them, its type covers them
  // all (see sharedType).
  function moneyFields(t, hasChildren, editable) {
    var own = ownFunding('task', t.id);
    var under = { name: t.name, noun: 'subtasks', refresh: function () { syncOpenFunding(descendantIds(t.id).concat(t.id), {}); },
      ids: function () { return descendantIds(t.id); }, money: function () { return subtaskMoney(t.id); } };
    var followsTasks = hasChildren && coveredBelow(own.amount, under);
    var type = followsTasks ? sharedType(under) : own.type;
    var sum = fmtBudget(allMoney(taskMoney(t.id)));
    var box = document.createElement('span'); box.className = 'row-money';
    if (!editable) {
      box.classList.add('read-only');
      box.textContent = sum + ' ' + (type ? FUNDING_LABEL[type] : 'Mixed');
      return box;
    }
    box.onclick = function (e) { e.stopPropagation(); }; // don't open the form

    var amount = document.createElement('input');
    amount.type = 'text'; amount.dataset.moneyField = 'amount' + t.id;
    amount.defaultValue = own.amount ? fmtBudget(own.amount) : '';
    amount.placeholder = sum;
    amount.setAttribute('aria-label', 'Funding for “' + t.name + '”');
    amount.title = hasChildren && !own.amount ? 'Sum of its subtasks. Type an amount to give this task its own.' : 'Funding, e.g. 25,000 or 25k';
    amount.onfocus = function () { if (amount.value === amount.defaultValue) amount.select(); };
    amount.onkeydown = function (e) {
      if (e.key === 'Escape') amount.value = amount.defaultValue;
      if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); amount.blur(); }
    };
    amount.onblur = function () {
      if (redrawingLabels || amount.value === amount.defaultValue) return;
      var value = parseMoney(amount.value);
      if (value === null) {
        showToast('“' + amount.value + '” isn\'t an amount. Try 25000, $25,000 or 25k.');
        amount.value = amount.defaultValue;
      } else saveRowFunding(t, { budget: value });
    };
    box.appendChild(amount);

    var select = document.createElement('select');
    select.dataset.moneyField = 'type' + t.id;
    select.setAttribute('aria-label', 'Funding type for “' + t.name + '”');
    select.innerHTML = (type ? '' : '<option value="" disabled selected>Mixed</option>') + Object.keys(FUNDING_LABEL).map(function (k) {
      return '<option value="' + k + '"' + (k === type ? ' selected' : '') + '>' + FUNDING_LABEL[k] + '</option>';
    }).join('');
    select.onchange = function () {
      if (followsTasks) openSwitchTypePopup(under, select.value, select.getBoundingClientRect(), function () { renderLabels(lastRows); });
      else saveRowFunding(t, { funding_type: select.value });
    };
    box.appendChild(select);
    return box;
  }
  // One save at a time, from the rows and the forms: the server writes the whole
  // task, so two at once (the amount, then quickly the type) could undo each other.
  var rowSaves = Promise.resolve();
  function saveRowFunding(t, change) {
    rowSaves = rowSaves.then(function () { return Api.updateTask(t.id, change); }).then(whenReleased).then(function (saved) {
      // Only what was changed: another save of this task may be waiting.
      Object.keys(change).forEach(function (k) { t[k] = saved[k]; });
      dropFailed(formKey('task', t.id), change);
      syncOpenFunding([t.id], change);
      render();
    }, function (err) {
      keepFailed(formKey('task', t.id), t.name, change, function (values) {
        return Api.updateTask(t.id, values).then(function (saved) { Object.assign(t, saved); });
      });
      showToast('Couldn\'t save the funding of “' + t.name + '”: ' + err.message);
      renderLabels(lastRows);
    });
  }
  // If the form of one of these tasks is open, brings its funding fields up to
  // date with a change made in the list, so saving the form doesn't undo it.
  function syncOpenFunding(ids, change) {
    var id = ids.filter(function (x) { return drawer.classList.contains('open') && drawer.dataset.editing === formKey('task', x); })[0];
    if (!id) return;
    var input = document.getElementById('bf-budget');
    if ('budget' in change) input.value = change.budget || '';
    if (!('budget' in change)) drawer.querySelector('input[name="bf-funding"][value="' + taskById[id].funding_type + '"]').checked = true;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // The "+" at the end of a row, for adding something under it.
  function addButton(name, onClick) {
    var el = document.createElement('button');
    el.type = 'button'; el.className = 'add-sub'; el.textContent = '+';
    el.title = 'Add under “' + name + '”'; el.setAttribute('aria-label', el.title);
    el.onclick = function (e) { e.stopPropagation(); onClick(el.getBoundingClientRect()); };
    return el;
  }

  // Clickable warning on a row. `onClick` gets the badge's position, to open a
  // popup beside it.
  function overBadge(text, message, onClick) {
    var el = document.createElement('button');
    el.type = 'button'; el.className = 'over-badge'; el.textContent = text; el.title = message;
    el.setAttribute('aria-label', message);
    el.onclick = function (e) { e.stopPropagation(); onClick(el.getBoundingClientRect()); };
    return el;
  }

  // Height of the scrollable label/timeline content. Both panes must use the
  // same value to scroll together; the portfolio view has one extra row for
  // the quick "Add project" control.
  function contentHeight(rows) {
    return (rows.length + (state.view === 'portfolio' && !viewOnly ? 1 : 0)) * ROW_H;
  }

  // Quick-add row under the project list: a button that turns into a name
  // field. Enter creates the project, Escape (or leaving it empty) cancels.
  // Dates, color and status get the same defaults as the full "Add Project" form.
  // An unfinished name is kept in newProjectDraft so a re-render doesn't lose it.
  var newProjectDraft = null; // null = showing the button
  function fillAddProjectRow(row, focusInput) {
    row.innerHTML = '';
    if (newProjectDraft === null) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '+ Add project';
      btn.onclick = function () { newProjectDraft = ''; fillAddProjectRow(row, true); };
      row.appendChild(btn);
      return;
    }
    var input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 200;
    input.placeholder = 'Project name, then Enter';
    input.setAttribute('aria-label', 'New project name');
    input.value = newProjectDraft;
    function cancel() { newProjectDraft = null; fillAddProjectRow(row, false); }
    input.oninput = function () { newProjectDraft = input.value; };
    input.onblur = function () {
      if (input.isConnected && !input.disabled && !input.value.trim()) cancel();
    };
    input.onkeydown = function (e) {
      if (e.isComposing) return; // Enter is confirming an IME suggestion
      if (e.key === 'Escape') { input.onblur = null; cancel(); return; }
      if (e.key !== 'Enter') return;
      e.preventDefault();
      addDraftProject();
    };
    input.disabled = addingProject;
    row.appendChild(input);
    if (focusInput) input.focus();
  }
  // Creates the project whose name is in the quick-add row, if any.
  var addingProject = false;
  function addDraftProject() {
    var name = (newProjectDraft || '').trim();
    if (!name || addingProject) return;
    addingProject = true; // prevents a second Enter creating a duplicate
    renderLabels(lastRows);
    createProject(Object.assign({ name: name, status: 'active', color: nextProjectColor() }, newProjectDates())).then(function () {
      addingProject = false;
      newProjectDraft = null;
      computeRange();
      render();
      var ts = document.getElementById('board-timeline-scroll');
      ts.scrollTop = 0; // new projects appear at the top of the list
    }).catch(function (err) {
      addingProject = false;
      renderLabels(lastRows);
      showToast('Couldn\'t add “' + name + '”: ' + err.message);
    });
  }

  // Renders everything in the main timeline pane for `rows`: per-row
  // click/zebra backgrounds, an SVG layer of dependency + transition arrows,
  // task/project bars (bold-outlined + critical-highlighted where
  // applicable), marker badges, and the "today" line. This is the single
  // largest render* function since the timeline is where most of the
  // board's visual complexity lives.
  function renderTimeline(rows, markerNumbers) {
    var inner = document.getElementById('board-timeline-inner');
    var totalH = rows.length * ROW_H;
    inner.style.width = state.range.totalWidth + 'px';
    inner.style.height = contentHeight(rows) + 'px';
    inner.innerHTML = '';

    var crit = (state.showCritical && state.view !== 'portfolio') ? computeCriticalPath(state.view) : { taskIds: {}, edges: {} };

    rows.forEach(function (r, i) {
      var bg = document.createElement('div');
      bg.className = 'board-row-bg' + (r.type === 'spacer' ? ' spacer' : ' clickable') + (i % 2 ? ' alt' : '') + (r.sectionEnd ? ' section-end' : '');
      if (r.section && sectionsShown()) bg.style.backgroundColor = r.section.tint;
      bg.style.top = (i * ROW_H) + 'px'; bg.style.height = ROW_H + 'px';
      bg.style.width = state.range.totalWidth + 'px';
      bg.style.backgroundImage = 'linear-gradient(to right, var(--line) 1px, transparent 1px)';
      // A line every week, or every four when weeks would be too close together.
      bg.style.backgroundSize = (state.pxPerDay * (state.pxPerDay < 3 ? 28 : 7)) + 'px 100%';
      bg.style.backgroundRepeat = 'repeat-x';
      if (r.type === 'project') {
        bg.onclick = function () { clickProject(r.project.id); };
      } else if (r.type === 'marker') {
        bg.onclick = function () { selectMarker(r.marker, bg); };
      } else if (r.type === 'task') {
        bg.onclick = function () { openTaskDrawer(r.task.id, r.project.id); };
      }
      inner.appendChild(bg);
    });

    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'board-deps');
    svg.setAttribute('width', state.range.totalWidth);
    svg.setAttribute('height', totalH);
    var defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    defs.innerHTML = '<marker id="board-arrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">' +
      '<path d="M0,0 L6,3 L0,6 Z" fill="#9AA4AD"/></marker>' +
      '<marker id="board-arrow-crit" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">' +
      '<path d="M0,0 L6,3 L0,6 Z" fill="' + getComputedColor('--critical') + '"/></marker>' +
      '<marker id="board-arrow-transition" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">' +
      '<path d="M0,0 L6,3 L0,6 Z" fill="#3C6E9E"/></marker>';
    svg.appendChild(defs);
    var idxOf = {};
    rows.forEach(function (r, i) { if (r.type === 'task') idxOf[r.task.id] = i; });
    rows.forEach(function (r) {
      if (r.type !== 'task') return;
      (dependsOnIndex[r.task.id] || []).forEach(function (depId) {
        if (!(depId in idxOf)) return;
        var predTask = taskById[depId];
        var predY = idxOf[depId] * ROW_H + ROW_H / 2;
        var succY = idxOf[r.task.id] * ROW_H + ROW_H / 2;
        var predX = xFor(taskRange(predTask.id).end);
        var succX = xFor(taskRange(r.task.id).start);
        var midX = Math.max(predX + 14, succX - 14);
        var isCrit = !!crit.edges[depId + '>' + r.task.id];
        var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        // Elbow connector: horizontal out of the predecessor, vertical across
        // to the successor's row, horizontal into the successor (with the
        // final leg short of succX to leave room for the arrowhead marker).
        var d = 'M ' + predX + ' ' + predY + ' H ' + midX + ' V ' + succY + ' H ' + (succX - 6);
        path.setAttribute('d', d);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', isCrit ? getComputedColor('--critical') : '#B7C0C9');
        path.setAttribute('stroke-width', isCrit ? '2.5' : '1.5');
        path.setAttribute('marker-end', isCrit ? 'url(#board-arrow-crit)' : 'url(#board-arrow)');
        path.dataset.linkKey = depId + '>' + r.task.id;
        // Critical-path edges are appended last (drawn on top); ordinary
        // edges are inserted right after <defs> (drawn first/underneath),
        // so a highlighted critical arrow is never visually covered by a
        // non-critical one crossing over it.
        if (isCrit) svg.appendChild(path); else svg.insertBefore(path, svg.firstChild.nextSibling);
      });
    });
    transitions.forEach(function (tr) {
      if (!(tr.from_task in idxOf) || !(tr.to_task in idxOf)) return;
      var fromY = idxOf[tr.from_task] * ROW_H + ROW_H / 2;
      var toY = idxOf[tr.to_task] * ROW_H + ROW_H / 2;
      var x = xFor(parseDate(tr.on_date));
      var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M ' + x + ' ' + fromY + ' L ' + x + ' ' + toY);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', '#3C6E9E');
      path.setAttribute('stroke-width', '1.5');
      path.setAttribute('stroke-dasharray', '5,3');
      path.setAttribute('marker-end', 'url(#board-arrow-transition)');
      svg.appendChild(path);
    });
    inner.appendChild(svg);

    function drawMarker(m, project, top, isCrit) {
      var markerDef = MARKER_TYPES[m.marker_type];
      var marker = document.createElement('div');
      marker.className = 'board-task-marker board-task-marker-' + m.marker_type + (isCrit ? ' critical' : '') + (m.id === focusedMarkerId ? ' focused' : '');
      marker.dataset.markerId = m.id;
      marker.style.left = xFor(parseDate(m.on_date)) + 'px'; marker.style.top = (top + ROW_H / 2) + 'px';
      marker.style.color = markerDef.color || projectColor(project);
      marker.title = markerDef.label + ' ' + markerNumbers[m.id] + (m.description ? ': ' + m.description : '') + ' · ' + fmtShort(parseDate(m.on_date));
      marker.onclick = function (e) { e.stopPropagation(); selectMarker(m, marker); };
      var symEl = document.createElement('span'); symEl.className = 'symbol'; symEl.textContent = markerDef.symbol;
      marker.appendChild(symEl);
      var numEl = document.createElement('span'); numEl.className = 'num'; numEl.textContent = markerNumbers[m.id];
      marker.appendChild(numEl);
      inner.appendChild(marker);
    }

    rows.forEach(function (r, i) {
      var top = i * ROW_H;
      if (r.type === 'project') {
        var s = projectDates(r.project);
        if (s) { // else it has no dates and no tasks, so no bar
          var bar = makeBar(projectColor(r.project), xFor(s.start), Math.max(xFor(s.end) - xFor(s.start), Math.max(state.pxPerDay * 0.6, 4)), top, r.project.name, false, false, projectMoney(r.project.id),
            fundingKinds(ownFunding('project', r.project.id).type, tasks.filter(function (x) { return x.project === r.project.id; }).map(function (x) { return x.id; })));
          bar.classList.add('rollup');
          bar.onclick = function () { clickProject(r.project.id); };
          inner.appendChild(bar);
        }
        (markersByProject[r.project.id] || []).forEach(function (m) { drawMarker(m, r.project, top, false); });
      } else if (r.type === 'task') { // marker rows stay blank here; the marker is on its task's or project's bar
        var t = r.task;
        var isCritTask = !!crit.taskIds[t.id];
        if (r.hasChildren) {
          var range = taskRange(t.id);
          var x0s = xFor(range.start), x1s = xFor(range.end);
          var sumBar = makeBar(taskColor(t), x0s, Math.max(x1s - x0s, Math.max(state.pxPerDay * 0.6, 4)), top, t.name, false, false, taskMoney(t.id), fundingKinds(null, descendantIds(t.id)));
          sumBar.classList.add('rollup');
          if (isCritTask) sumBar.classList.add('critical');
          sumBar.onclick = function () { openTaskDrawer(t.id, r.project.id); focusTask(t.id); };
          inner.appendChild(sumBar);
        } else {
          var x0 = xFor(taskStartDate(t)), x1 = xFor(taskEndDate(t));
          var bar2 = makeBar(taskColor(t), x0, Math.max(x1 - x0, Math.max(state.pxPerDay * 0.6, 4)), top, t.name, true, t.status, taskMoney(t.id), [ownFunding('task', t.id).type]);
          if (isCritTask) bar2.classList.add('critical');
          bar2.onclick = function () { openTaskDrawer(t.id, r.project.id); focusTask(t.id); };
          inner.appendChild(bar2);
        }
        (markersByTask[t.id] || []).forEach(function (m) { drawMarker(m, r.project, top, isCritTask); });
      }
    });

    if (TODAY >= state.range.start && TODAY <= state.range.end) {
      var tl = document.createElement('div');
      tl.className = 'board-today-line';
      tl.style.left = xFor(TODAY) + 'px';
      tl.style.height = totalH + 'px';
      inner.appendChild(tl);
      var flag = document.createElement('div');
      flag.className = 'board-today-flag';
      flag.style.left = xFor(TODAY) + 'px';
      flag.textContent = 'TODAY';
      inner.appendChild(flag);
    }
  }

  // Reads a CSS custom property (e.g. '--critical') off #board-app so SVG
  // attributes (which can't reference `var(--x)` directly the way element
  // style/fill CSS can) get the same themed color as the rest of the UI.
  function getComputedColor(varName) {
    return getComputedStyle(document.getElementById('board-app')).getPropertyValue(varName).trim() || '#A6231F';
  }

  // Builds one Gantt bar element (used for both leaf task bars and
  // project/summary rollup bars), with a status-color strip along the top for
  // leaf tasks and a text tag. If it has any money (see taskMoney), the bar shows
  // how that's funded: solid = obligated, see-through = allocated, diagonal
  // stripes = unfunded, white dots = leveraged.
  // With no money yet, the whole bar shows `kinds`, the funding types it's set to.
  function makeBar(color, left, width, top, label, showStatus, status, money, kinds) {
    var bar = document.createElement('div');
    bar.className = 'board-bar' + (status === 'complete' ? ' complete' : '');
    bar.style.left = left + 'px'; bar.style.width = width + 'px'; bar.style.top = (top + 9) + 'px';
    var barTotal = allMoney(money);
    bar.classList.add('funded');
    bar.style.setProperty('--bar-color', color);
    bar.title = label + '\n' + (barTotal > 0 ? moneyText(money) : 'No funding amount yet · ' + kinds.map(function (k) { return FUNDING_LABEL[k]; }).join(', '));
    Object.keys(FUNDING_LABEL).forEach(function (kind) {
      var share = barTotal > 0 ? money[kind] / barTotal : (kinds.indexOf(kind) > -1 ? 1 / kinds.length : 0);
      if (!share) return;
      var seg = document.createElement('div');
      seg.className = 'funding ' + kind;
      seg.style.width = (share * 100) + '%';
      bar.appendChild(seg);
    });
    if (showStatus && status) {
      var strip = document.createElement('div');
      strip.className = 'status-strip';
      strip.style.background = status === 'at_risk' ? 'var(--risk)' : (status === 'complete' ? 'var(--complete)' : 'var(--ontrack)');
      bar.appendChild(strip);
    }
    var tag = document.createElement('div');
    tag.className = 'tag';
    tag.textContent = label;
    bar.appendChild(tag);
    return bar;
  }

  /* ============ toast ============ */
  var toastTimer = null;
  // Shows a transient toast message for 4s, replacing any
  // currently-showing toast (resets the timer rather than stacking messages).
  // `ok` = good news, so not in the warning color.
  function showToast(message, ok) {
    var el = document.getElementById('board-toast');
    el.classList.toggle('ok', !!ok);
    el.textContent = message;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 4000);
  }

  /* ============ scroll sync ============ */
  // Keeps the three independently-scrollable panes (timeline body, label
  // column, timeline header) in lockstep: the label column mirrors the
  // timeline's vertical scroll, the header mirrors its horizontal scroll,
  // and vice versa for the label column's own vertical scroll. The
  // `syncing` flag prevents infinite ping-pong between the two onscroll
  // handlers (setting scrollTop/scrollLeft programmatically fires another
  // scroll event, which would otherwise re-trigger the other handler).
  function syncHeaderScroll() {
    var ts = document.getElementById('board-timeline-scroll');
    var ls = document.getElementById('board-label-scroll');
    var hs = document.getElementById('board-tl-head-scroll');
    var os = document.getElementById('board-track-scroll');
    var syncing = false;
    ts.onscroll = function () {
      if (syncing) return;
      syncing = true;
      ls.scrollTop = ts.scrollTop;
      hs.scrollLeft = ts.scrollLeft;
      os.scrollLeft = ts.scrollLeft;
      syncing = false;
    };
    ls.onscroll = function () {
      if (syncing) return;
      syncing = true;
      ts.scrollTop = ls.scrollTop;
      syncing = false;
    };
  }

  /* ============ drawer (docked sidebar) ============ */
  // The drawer is a single docked sidebar element reused for both the task
  // form (openTaskDrawer) and the project form (openProjectDrawer) — each
  // open*Drawer call wipes and rebuilds #board-drawer-body/-foot rather than
  // there being separate drawer instances.
  var drawer = document.getElementById('board-drawer');
  document.getElementById('board-drawer-close').onclick = function () {
    if (formUnsaved()) saveForm(openForm, true, true);
    else closeDrawer();
  };
  function openDrawer() { drawer.classList.add('open'); }
  function closeDrawer() { drawer.classList.remove('open'); openForm = null; setMoneyDraft(null); }

  /* ---- details, for those who can't edit ---- */
  // Shows [label, text] pairs in the drawer, leaving out the empty ones.
  function openDetails(title, pairs) {
    openForm = null;
    setMoneyDraft(null);
    drawer.dataset.editing = '';
    document.getElementById('board-drawer-title').textContent = title;
    var list = document.createElement('dl'); list.className = 'board-details';
    pairs.forEach(function (pair) {
      if (!pair[1]) return;
      var dt = document.createElement('dt'); dt.textContent = pair[0]; list.appendChild(dt);
      var dd = document.createElement('dd'); dd.textContent = pair[1]; list.appendChild(dd);
    });
    var body = document.getElementById('board-drawer-body');
    body.innerHTML = '';
    body.appendChild(list);
    var foot = document.getElementById('board-drawer-foot');
    foot.innerHTML = '';
    var close = document.createElement('button'); close.className = 'btn secondary'; close.textContent = 'Close';
    close.onclick = closeDrawer;
    foot.appendChild(close);
    openDrawer();
  }
  // Only the kinds of money there are, one per line.
  function moneyLines(money) {
    return Object.keys(FUNDING_LABEL).filter(function (k) { return money[k] > 0; })
      .map(function (k) { return fmtBudget(money[k]) + ' ' + FUNDING_LABEL[k].toLowerCase(); }).join('\n');
  }
  function openTaskDetails(t) {
    var range = taskRange(t.id), parent = taskById[t.parent];
    var status = taskStatusRollup(t.id);
    openDetails(t.name, [
      ['Project', projectById[t.project].name],
      ['Part of', parent && parent.name],
      ['Assignee', t.assignee_name],
      ['Dates', fmtChange(range.start, range.end)],
      ['Status', STATUS_LABEL[status] || status],
      ['Funding', moneyLines(taskMoney(t.id))],
      ['Depends on', (dependsOnIndex[t.id] || []).map(function (id) { return (taskById[id] || {}).name; }).filter(Boolean).join('\n')],
      ['Transitions to', (transitionsFromIndex[t.id] || []).filter(function (tr) { return taskById[tr.to_task]; }).map(function (tr) {
        var to = taskById[tr.to_task];
        return to.name + (to.project !== t.project ? ' [' + projectById[to.project].name + ']' : '') + ', ' + fmtLong(parseDate(tr.on_date));
      }).join('\n')],
    ]);
  }
  function openProjectDetails(p) {
    var dates = projectDates(p), stats = projectStats(p.id);
    openDetails(p.name, [
      ['Owner', p.owner_name],
      ['Section', p.section && sectionOf(p).label],
      ['Dates', dates && fmtChange(dates.start, dates.end)],
      ['At risk', stats.total ? stats.atrisk + ' of ' + stats.total + ' tasks' : ''],
      ['Funding', moneyLines(projectMoney(p.id))],
    ]);
  }
  function openMarkerDetails(m) {
    var label = MARKER_TYPES[m.marker_type].label;
    openDetails(m.description || label, [
      ['Type', label],
      ['Date', fmtLong(parseDate(m.on_date))],
      [m.task ? 'Task' : 'Project', markerOwner(m).name],
    ]);
  }

  /* ---- autosave ---- */
  // The editable form in the drawer saves itself when you click anywhere outside
  // it, close it with the x, or leave the page. Only Cancel drops changes.
  //   key           formKey() of the item
  //   item          the saved task or project (id null = not created yet)
  //   read()        { values } to save, or { error, field } if something's wrong
  //   send(values, skipLinks)  saves them -> Promise of { saved, ok }
  //   linksUnsaved()  whether the relationship lists have changes (tasks only)
  //   reopen(saved) shows something just created as an existing item
  //   refresh()     redoes the live checks
  //   errorBox      where errors go
  var openForm = null;
  // The values that differ from what's saved, or null if none do.
  function changedValues(values, item) {
    var changed = null;
    Object.keys(values).forEach(function (k) {
      var now = values[k], was = item[k];
      var same = typeof now === 'number' ? parseFloat(was || 0) === now : (now || null) === (was || null);
      if (!same) { changed = changed || {}; changed[k] = now; }
    });
    return changed;
  }
  function formUnsaved() {
    if (!openForm || openForm.saving) return false;
    var r = openForm.read();
    if (!openForm.item.id) return !!r.name; // a new one counts once it has a name
    return !!(r.error || changedValues(r.values, openForm.item) || (openForm.linksUnsaved && openForm.linksUnsaved()));
  }
  // Starts saving a form; returns false if what's typed can't be saved. `auto` =
  // the Save button wasn't used, so a toast says what happened.
  function saveForm(form, closeAfter, auto) {
    var isNew = !form.item.id, r = form.read(), draft = moneyDraft;
    if (isNew && form.saving) return true; // don't create it twice
    if (r.error) {
      form.errorBox.textContent = r.error;
      r.field.focus();
      if (auto) showToast('Not saved yet. ' + r.error + ' Or press Cancel to drop your changes.');
      return false;
    }
    form.errorBox.textContent = '';
    form.saving = true;
    var values = isNew ? r.values : changedValues(r.values, form.item);
    rowSaves = rowSaves.then(function () { return form.send(values); }).then(whenReleased).then(function (result) {
      form.saving = false;
      if (moneyDraft === draft) moneyDraft = null; // it's saved now
      if (!isNew) dropFailed(form.key, values, true);
      computeRange();
      if (openForm === form && result.ok) {
        if (closeAfter) closeDrawer();
        else if (isNew) form.reopen(result.saved);
      }
      render();
      if (openForm) openForm.refresh();
      updateSaveStatus();
      if (auto && result.ok) showToast('Saved “' + result.saved.name + '”', true);
    }).catch(function (err) {
      form.saving = false;
      if (openForm === form) form.errorBox.textContent = err.message;
      else keepFailed(isNew ? null : form.key, r.name, values, form.send);
      updateSaveStatus();
      if (auto || openForm !== form) showToast('Couldn\'t save “' + r.name + '”: ' + err.message);
    });
    return true;
  }
  // On the click rather than the press, and before whatever was clicked reacts
  // to it, since that may replace the form. If the form can't be saved, the click
  // is dropped so that nothing typed is lost.
  document.addEventListener('click', function (e) {
    if (drawer.contains(e.target) || (popup && popup.contains(e.target))) return;
    if (formUnsaved() && !saveForm(openForm, false, true)) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  window.addEventListener('beforeunload', function (e) {
    if (popup && popup.leave && !popup.leave()) e.preventDefault();
    if (failedSaves.length || newProjectDraft) e.preventDefault(); // the browser asks first
    if (!formUnsaved()) return;
    // Relationships are saved after the task itself, which closing could cut
    // short, so the browser asks first.
    var ask = openForm.linksUnsaved && openForm.linksUnsaved();
    if (!saveForm(openForm, false, true) || ask) e.preventDefault();
  });

  /* ---- save status and "Save all changes" ---- */
  // Changes that couldn't be saved after their form, popup or field was gone:
  // { key, name, values, send, skipLinks }. Kept until they're saved or discarded.
  var failedSaves = [];
  function keepFailed(key, name, values, send) {
    failedSaves.push({ key: key, name: name, values: values, send: send });
    updateSaveStatus();
  }
  // Something was saved, so older failed values for the same fields are out of
  // date and mustn't overwrite it. `form` = its relationships were saved too.
  function dropFailed(key, values, form) {
    failedSaves = failedSaves.filter(function (f) {
      if (!key || f.key !== key) return true;
      if (form) f.skipLinks = true;
      var left = null;
      Object.keys(f.values || {}).forEach(function (k) {
        if (!values || !(k in values)) { left = left || {}; left[k] = f.values[k]; }
      });
      f.values = left;
      return !!left;
    });
  }
  // Tries the failed ones again, oldest first.
  var retrying = false;
  function retryFailed() {
    if (retrying || !failedSaves.length) return;
    retrying = true;
    var failure = null;
    rowSaves = rowSaves.then(function () {
      return failedSaves.slice().reduce(function (before, f) {
        return before.then(function () {
          if (failedSaves.indexOf(f) === -1) return; // replaced by a newer save
          // If its form is open again, that has to show the new values.
          var form = f.key && openForm && openForm.key === f.key && !formUnsaved() ? openForm : null;
          return f.send(f.values, f.skipLinks).then(function () {
            failedSaves = failedSaves.filter(function (x) { return x !== f; });
            if (form && openForm === form) form.reopen(form.item);
          }, function (err) {
            if (f.key && err.status === 404) failedSaves = failedSaves.filter(function (x) { return x !== f; }); // deleted since
            else failure = '“' + f.name + '”: ' + err.message;
          });
        });
      }, Promise.resolve());
    }).then(whenReleased).then(function () {
      retrying = false;
      rebuildIndexes();
      computeRange();
      render();
      updateSaveStatus();
      if (failure) showToast('Couldn\'t save ' + failure); else showToast('All changes saved', true);
    });
  }
  // Redone after every click and keystroke, once whatever it did has happened.
  var statusTimer = null;
  function updateSaveStatus() {
    clearTimeout(statusTimer);
    statusTimer = setTimeout(function () {
      var text = document.getElementById('board-save-status'), n = failedSaves.length;
      var saving = savesRunning > 0 || retrying;
      var unsaved = formUnsaved() || !!newProjectDraft || !!(popup && popup.unsaved && popup.unsaved());
      var message = saving ? 'Saving…'
        : n ? '⚠ ' + n + ' change' + (n === 1 ? '' : 's') + ' couldn\'t be saved'
        : unsaved ? 'Unsaved changes' : 'All changes saved';
      if (text.textContent !== message) text.textContent = message;
      text.className = 'board-save-status board-edit-only' + (saving ? '' : n ? ' failed' : unsaved ? ' unsaved' : '');
      text.title = failedSaves.map(function (f) { return f.name; }).join(', ');
      document.getElementById('board-save-all').disabled = saving || !(n || unsaved);
      document.getElementById('board-discard-failed').hidden = saving || !n;
    }, 0);
  }
  ['input', 'change', 'click', 'keyup'].forEach(function (type) { document.addEventListener(type, updateSaveStatus); });
  // An open form or popup has already saved itself by now, because this button
  // is outside it. That leaves what failed, and a half-entered new project.
  document.getElementById('board-save-all').onclick = function () {
    if (popup && popup.leave) { // reached by keyboard
      if (!popup.leave()) return;
      closePopup();
    }
    retryFailed();
    addDraftProject();
  };
  document.getElementById('board-discard-failed').onclick = function (e) {
    var dropping = failedSaves.slice();
    openConfirmPopup(e.currentTarget.getBoundingClientRect(), {
      title: 'Discard ' + (dropping.length === 1 ? 'this change' : 'these changes') + '?',
      lines: dropping.map(function (f) { return [f.name, '']; }),
      hint: 'What was last saved is kept.',
      action: 'Discard',
      danger: true,
      onConfirm: function () {
        failedSaves = failedSaves.filter(function (f) { return dropping.indexOf(f) === -1; });
        updateSaveStatus();
        return Promise.resolve();
      },
    });
  };

  // Redrawing the board between a mouse press and its release would swallow the
  // click, so redraws after a save wait for the release. Passes `value` along.
  var pressed = false;
  document.addEventListener('pointerdown', function () { pressed = true; }, true);
  ['pointerup', 'pointercancel'].forEach(function (type) {
    document.addEventListener(type, function () { pressed = false; }, true);
  });
  function whenReleased(value) {
    if (!pressed) return Promise.resolve(value);
    return new Promise(function (resolve) {
      document.addEventListener('pointerup', function () { setTimeout(function () { resolve(value); }, 30); }, { capture: true, once: true });
      setTimeout(function () { resolve(value); }, 500); // scroll bars don't always report the release
    });
  }
  // If the form for `key` is open, puts values that were just saved elsewhere
  // (by a warning's popup) into its fields, so saving the form doesn't undo them.
  function syncOpenForm(key, values) {
    if (!drawer.classList.contains('open') || drawer.dataset.editing !== key) return;
    Object.keys(values).forEach(function (id) { document.getElementById(id).value = values[id]; });
    Object.keys(values).forEach(function (id) { document.getElementById(id).dispatchEvent(new Event('input', { bubbles: true })); });
  }

  // ---- Small form-field builders used by both openTaskDrawer and openProjectDrawer ----
  // Each returns a <div class="board-field"> wrapping a labeled input/select,
  // built via innerHTML for brevity; user-supplied text values are run
  // through escapeHtml to keep them from being interpreted as markup.
  function fieldText(label, id, val) {
    var f = document.createElement('div'); f.className = 'board-field';
    f.innerHTML = '<label for="' + id + '">' + label + '</label><input type="text" id="' + id + '" value="' + escapeHtml(val || '') + '">';
    return f;
  }
  function fieldDate(label, id, val) {
    var f = document.createElement('div'); f.className = 'board-field';
    f.innerHTML = '<label for="' + id + '">' + label + '</label><input type="date" id="' + id + '" value="' + val + '">';
    return f;
  }
  // Color picker: the palette, any other color, and (tasks only) following what
  // it's under, given as { label, color }, which is stored as ''. onPick gets the
  // color to show. Returns { field, value(), follow(newFollowed) }.
  function fieldColor(chosen, followed, onPick) {
    var f = document.createElement('div'); f.className = 'board-field';
    var label = document.createElement('label'); label.textContent = 'Color'; f.appendChild(label);
    var wrap = document.createElement('div'); wrap.className = 'board-swatches';
    f.appendChild(wrap);
    chosen = chosen || '';
    function pick(c) { chosen = c; draw(); onPick(c || followed.color); }
    function swatch(value, title) {
      var b = document.createElement('button'); b.type = 'button'; b.className = 'sw'; b.title = title;
      b.setAttribute('aria-label', title);
      b.onclick = function () { pick(value); };
      wrap.appendChild(b);
      return b;
    }
    var follow = followed ? swatch('', '') : null;
    if (follow) follow.classList.add('follow');
    var palette = PROJECT_COLORS.map(function (c) { var b = swatch(c, c); b.style.background = c; return b; });
    var custom = document.createElement('span'); custom.className = 'sw custom'; custom.title = 'Any other color';
    var input = document.createElement('input'); input.type = 'color'; input.setAttribute('aria-label', custom.title);
    input.oninput = function () { pick(input.value.toUpperCase()); };
    custom.appendChild(input);
    wrap.appendChild(custom);
    function draw() {
      if (follow) {
        follow.textContent = follow.title = followed.label;
        follow.setAttribute('aria-label', followed.label);
        follow.style.setProperty('--follow', followed.color);
        mark(follow, !chosen);
      }
      var at = PROJECT_COLORS.indexOf(chosen.toUpperCase());
      palette.forEach(function (b, i) { mark(b, i === at); });
      var other = !!chosen && at === -1;
      custom.style.background = other ? chosen : '';
      custom.classList.toggle('sel', other);
      input.value = (chosen || (followed && followed.color) || PROJECT_COLORS[0]).toLowerCase();
    }
    function mark(b, on) { b.classList.toggle('sel', on); b.setAttribute('aria-pressed', String(on)); }
    draw();
    return {
      field: f,
      value: function () { return chosen; },
      follow: function (now) { followed = now; draw(); if (!chosen) onPick(now.color); },
    };
  }
  // One free-text amount plus which kind of money it is.
  function fieldFunding(budget, type, color) {
    var f = document.createElement('div'); f.className = 'board-field board-funding';
    f.style.setProperty('--bar-color', color);
    var amount = parseFloat(budget || 0);
    f.innerHTML = '<label for="bf-budget">Funding ($)</label>' +
      '<input type="text" inputmode="decimal" id="bf-budget" placeholder="e.g. 25,000 or 25k" value="' + (amount ? amount.toLocaleString('en-US') : '') + '">' +
      '<div class="types" role="radiogroup" aria-label="Funding type">' +
      Object.keys(FUNDING_LABEL).map(function (k) {
        return '<label><input type="radio" name="bf-funding" value="' + k + '"' + (k === type ? ' checked' : '') + '>' +
          '<span class="funding-swatch"><span class="funding ' + k + '"></span></span>' + FUNDING_LABEL[k] + '</label>';
      }).join('') + '</div>';
    return f;
  }
  // Makes the type buttons of a fieldFunding `f` act on what's under a task or
  // project while its own amount is blank or covered (see coveredBelow), since
  // all its money is down there:
  // they show the type it all has (none if it's mixed), and picking another
  // offers to switch everything. `under` is null if there's nothing under it, or
  // { name, noun, ids() = every task under it, money() = what they add up to,
  // refresh() = redo the form's checks }. Returns a function giving the type to
  // use for the item itself. Must be called before adding other listeners to `f`.
  function setUpFundingTypes(f, savedType, under) {
    var amountInput = f.querySelector('#bf-budget');
    function checked() { return f.querySelector('input[name="bf-funding"]:checked'); }
    function type() { return checked() ? checked().value : savedType; }
    function followsTasks() { return !!under && coveredBelow(parseMoney(amountInput.value), under); }
    function sync() {
      var show = type();
      if (followsTasks()) show = sharedType(under);
      Array.prototype.forEach.call(f.querySelectorAll('input[name="bf-funding"]'), function (el) { el.checked = el.value === show; });
    }
    f.addEventListener('input', function (e) {
      if (e.target === amountInput || !followsTasks()) { sync(); return; }
      e.stopImmediatePropagation(); // nothing about the item itself changed
      openSwitchTypePopup(under, e.target.value, e.target.parentElement.getBoundingClientRect(), sync);
    });
    sync();
    type.follows = followsTasks;
    return type;
  }
  // The funding types these tasks are set to, or just `ownType` if there are none.
  function fundingKinds(ownType, ids) {
    if (!ids.length) return [ownType];
    return Object.keys(FUNDING_LABEL).filter(function (k) { return ids.some(function (id) { return ownFunding('task', id).type === k; }); });
  }
  // Whether all the money of something is in what's under it, so that its own
  // type makes no difference: its own amount is blank, or no more than that.
  function coveredBelow(amount, under) { return amount !== null && amount <= cents(allMoney(under.money())); }
  // The funding type everything under something has, or null if it's mixed.
  function sharedType(under) {
    var money = under.money(), kinds = Object.keys(FUNDING_LABEL).filter(function (k) { return money[k] > 0; });
    if (!kinds.length) { // no money yet, so go by the types alone
      kinds = fundingKinds(null, under.ids());
    }
    return kinds.length === 1 ? kinds[0] : null;
  }
  // Confirms and then gives every task under something the same funding type.
  function openSwitchTypePopup(under, type, at, onClosed) {
    var label = FUNDING_LABEL[type], money = under.money();
    var changing = under.ids().filter(function (id) { return taskById[id].funding_type !== type; });
    var moving = Object.keys(FUNDING_LABEL).filter(function (k) { return k !== type && money[k] > 0; });
    openConfirmPopup(at, {
      title: 'Switch all ' + under.noun + ' to ' + label + '?',
      lines: moving.map(function (k) { return [FUNDING_LABEL[k] + ' → ' + label, fmtBudget(money[k])]; }),
      hint: 'Changes ' + changing.length + ' task' + (changing.length === 1 ? '' : 's') + ' at every level under “' + under.name + '”, and saves right away.',
      action: 'Switch all',
      onClosed: onClosed,
      onConfirm: function () {
        var failure = null;
        // Each save stands alone, so one failing doesn't hide the ones that worked.
        return Promise.all(changing.map(function (id) {
          return Api.updateTask(id, { funding_type: type }).then(function (saved) { Object.assign(taskById[id], saved); }, function (err) { failure = err; });
        })).then(function () {
          render();
          under.refresh();
          if (failure) throw failure;
        });
      },
    });
  }
  // One line of a live check under a field; `over` styles it as a warning.
  function checkLine(box, text, over) {
    var el = document.createElement('div'); el.textContent = (over ? '⚠ ' : '') + text;
    if (over) el.className = 'over';
    box.appendChild(el);
  }
  function checkButton(box, text, onClick) {
    var btn = document.createElement('button'); btn.type = 'button'; btn.className = 'btn secondary'; btn.textContent = text;
    btn.onclick = onClick;
    box.appendChild(btn);
  }
  // Says how the amount typed in #bf-budget compares with what's under it
  // (`below`, from things called `noun`). `refresh` re-runs the check after the
  // roll-up button clears the amount; leave it out to not offer that button.
  function checkAgainstTasks(box, amount, type, below, noun, refresh) {
    var sum = allMoney(below), left = cents(amount - sum);
    var Noun = noun.charAt(0).toUpperCase() + noun.slice(1);
    if (!amount) checkLine(box, 'Blank, so this is the sum of its ' + noun + ': ' + fmtBudget(sum) + '.');
    else if (left === 0) checkLine(box, '✓ Matches its ' + noun + ', which add up to ' + fmtBudget(sum) + '.');
    else if (left > 0) checkLine(box, Noun + ' add up to ' + fmtBudget(sum) + '. The other ' + fmtBudget(left) + ' counts as ' + FUNDING_LABEL[type].toLowerCase() + '.');
    else {
      checkLine(box, Noun + ' add up to ' + fmtBudget(sum) + ', which is ' + fmtBudget(-left) + ' more than this. Totals use the ' + noun + '.', true);
      if (refresh) checkButton(box, 'Roll up from ' + noun, function () { document.getElementById('bf-budget').value = ''; refresh(); });
    }
  }
  // A project's tasks as [id, label] for a dropdown: in the board's order, with
  // subtasks indented.
  function taskOptions(projectId) {
    var opts = [];
    (function add(under, depth) {
      if (depth > 20) return;
      under.forEach(function (x) {
        opts.push([x.id, '\u00a0'.repeat(depth * 4) + x.name]);
        add(childrenOf(x.id), depth + 1);
      });
    })(topLevelTasks(projectId), 0);
    return opts;
  }
  function fieldSelect(label, id, val, opts) {
    var f = document.createElement('div'); f.className = 'board-field';
    var html = '<label for="' + id + '">' + label + '</label><select id="' + id + '">';
    opts.forEach(function (o) { html += '<option value="' + o[0] + '"' + (o[0] === val ? ' selected' : '') + '>' + escapeHtml(o[1]) + '</option>'; });
    html += '</select>';
    f.innerHTML = html;
    return f;
  }
  function escapeHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

  // Opens the drawer as a create-or-edit form for a task (taskId null =
  // create; presetParentId pre-selects a parent when adding a subtask via
  // the "+" affordance on a row). Builds the whole form imperatively:
  // name/assignee/parent fields, schedule and status (editable for a leaf task,
  // calculated from subtasks for a summary task — see taskRange/
  // taskStatusRollup), funding with a live check of the sums, a collapsible
  // "Relationships" section (dependencies, transitions) for
  // existing tasks, and Save/Delete/Cancel buttons. Saving (see saveForm) writes the task
  // itself first, then reconciles both relationship lists against the server
  // in parallel (see saveDependencyChanges/saveTransitionChanges below) and
  // only closes the drawer if both succeeded. Markers are not edited here:
  // they have their own rows and popup (see openMarkerPopup).
  function openTaskDrawer(taskId, projectId, presetParentId) {
    var isNew = !taskId;
    if (!isNew && !canEdit[projectId]) { openTaskDetails(taskById[taskId]); return; }
    openForm = null; // a form that was already open has saved itself by now
    setMoneyDraft(null);
    drawer.dataset.editing = formKey('task', taskId);
    var project = projectById[projectId];
    var defaults = defaultDatesInProject(project);
    var t = isNew
      ? { id: null, project: projectId, parent: presetParentId || null, name: '', assignee: null, start_date: fmtDate(defaults.start), end_date: fmtDate(addDays(defaults.start, defaults.duration)), duration: defaults.duration, status: 'on_track', budget: 0, funding_type: 'allocated', color: '' }
      : taskById[taskId];
    var editable = canEdit[projectId];
    var hasKids = !isNew && !isLeaf(t.id);
    document.getElementById('board-drawer-title').textContent = isNew ? (presetParentId ? 'New subtask' : 'New task') : 'Edit task';
    var body = document.getElementById('board-drawer-body');
    var otherTasks = tasks.filter(function (x) { return x.project === projectId && x.id !== t.id; });
    var transitionTargets = tasks.filter(function (x) { return x.id !== t.id && canEdit[x.project]; });
    // Not under itself or anything below it, since that would create a cycle.
    var excluded = isNew ? [] : [t.id].concat(descendantIds(t.id));
    var parentOpts = [['', '— Top-level task —']].concat(taskOptions(projectId).filter(function (o) { return excluded.indexOf(o[0]) === -1; }));

    body.innerHTML = '';
    body.appendChild(fieldText('Name', 'bf-name', t.name));

    var assigneeOpts = [['', '— Unassigned —']];
    var seenAssignee = {};
    tasks.filter(function (x) { return x.project === projectId && x.assignee; }).forEach(function (x) {
      if (!seenAssignee[x.assignee]) { seenAssignee[x.assignee] = true; assigneeOpts.push([x.assignee, x.assignee_name]); }
    });
    if (t.assignee && !seenAssignee[t.assignee]) assigneeOpts.push([t.assignee, t.assignee_name]);
    body.appendChild(fieldSelect('Assignee', 'bf-assignee', t.assignee || '', assigneeOpts));

    body.appendChild(fieldSelect('Parent task', 'bf-parent', t.parent || '', parentOpts));

    if (hasKids) {
      var range = taskRange(t.id), st = taskStatusRollup(t.id);
      var info = document.createElement('div'); info.className = 'board-field';
      info.innerHTML = '<label>Schedule (calculated)</label>' +
        '<div style="font-size:12.5px;color:var(--ink);padding:9px 10px;background:var(--paper);border:1px solid var(--line);border-radius:3px;line-height:1.5;">' +
        fmtShort(range.start) + ' → ' + fmtShort(range.end) + ' &middot; ' + (STATUS_LABEL[st] || st) +
        '<br><span style="font-size:11px;color:var(--ink-faint)">Calculated from its subtasks. Edit them individually to change these dates.</span></div>';
      body.appendChild(info);

    } else {
      var row2 = document.createElement('div'); row2.className = 'board-row2';
      row2.appendChild(fieldDate('Start', 'bf-start', t.start_date));
      row2.appendChild(fieldDate('End', 'bf-end', t.end_date));
      body.appendChild(row2);

      body.appendChild(fieldSelect('Status', 'bf-status', t.status, [['on_track', 'On track'], ['at_risk', 'At risk'], ['complete', 'Complete']]));
    }
    body.appendChild(fieldFunding(t.budget, t.funding_type, taskColor(t)));
    // Live check of the typed amount against this task's subtasks, and against
    // the amount of the parent task or project it's under.
    var moneyCheck = document.createElement('div'); moneyCheck.className = 'board-money-check';
    moneyCheck.setAttribute('aria-live', 'polite');
    body.appendChild(moneyCheck);
    var fundingType = setUpFundingTypes(body.querySelector('.board-funding'), t.funding_type, hasKids && editable ? {
      name: t.name, noun: 'subtasks', refresh: refreshMoneyCheck,
      ids: function () { return descendantIds(t.id); }, money: function () { return subtaskMoney(t.id); },
    } : null);
    function refreshMoneyCheck() {
      var amount = parseMoney(document.getElementById('bf-budget').value);
      moneyCheck.innerHTML = '';
      if (amount === null) return;
      var type = fundingType();
      var below = hasKids ? subtaskMoney(t.id) : noMoney();
      if (hasKids) checkAgainstTasks(moneyCheck, amount, type, below, 'subtasks', editable && onFundingChange);
      var total = withOwnMoney(below, amount, type);
      var parent = taskById[document.getElementById('bf-parent').value];
      var limit = parseFloat((parent ? parent.budget : project.own_budget) || 0);
      if (limit > 0) {
        var siblings = (parent ? childrenOf(parent.id) : topLevelTasks(projectId)).filter(function (x) { return x.id !== t.id; });
        var used = siblings.reduce(function (s, x) { return s + allMoney(taskMoney(x.id)); }, 0) + allMoney(total);
        var spare = cents(limit - used);
        checkLine(moneyCheck, 'With this, ' + (parent ? 'subtasks' : 'tasks') + ' of “' + (parent || project).name + '” add up to ' + fmtBudget(used) + ' of its ' + fmtBudget(limit) +
          (spare < 0 ? ', which is ' + fmtBudget(-spare) + ' over.' : '.'), spare < 0);
      }
    }
    // Any change here also updates the totals of everything above this task.
    function onFundingChange() {
      var amount = parseMoney(document.getElementById('bf-budget').value);
      var parentVal = document.getElementById('bf-parent').value;
      setMoneyDraft(amount === null ? null : {
        key: formKey('task', t.id), amount: amount, type: fundingType(),
        project: projectId, parent: parentVal ? parseInt(parentVal, 10) : null,
        dates: isNew ? { start: parseDate(document.getElementById('bf-start').value || t.start_date), end: parseDate(document.getElementById('bf-end').value || t.end_date) } : null,
      });
      refreshMoneyCheck();
    }
    body.querySelector('.board-funding').addEventListener('input', onFundingChange); // the amount and the radio buttons
    document.getElementById('bf-parent').addEventListener('change', onFundingChange);
    refreshMoneyCheck();

    var funding = body.querySelector('.board-funding'), parentSelect = document.getElementById('bf-parent');
    function followed() {
      var parent = taskById[parentSelect.value];
      return { label: parent ? 'Same as parent task' : 'Same as project', color: inheritedColor(parent ? parent.id : null, projectId) };
    }
    var color = fieldColor(t.color, followed(), function (c) { funding.style.setProperty('--bar-color', c); });
    parentSelect.addEventListener('change', function () { color.follow(followed()); });
    body.appendChild(color.field);

    // "Relationships" is a collapsible section (dependencies/
    // transitions) rather than always-open fields, since most tasks have none;
    // it starts expanded only if the task already has at least one relationship.
    var relBody = body;
    if (!isNew) {
      var relCount = (dependsOnIndex[t.id] || []).length + (transitionsFromIndex[t.id] || []).length;
      var relExpanded = relCount > 0;
      var relSection = document.createElement('div'); relSection.className = 'board-rel-section';
      var relHeader = document.createElement('div'); relHeader.className = 'board-rel-header';
      var relChev = document.createElement('span'); relChev.className = 'board-rel-chev' + (relExpanded ? ' expanded' : ''); relChev.textContent = '▸';
      relHeader.appendChild(relChev);
      var relTitle = document.createElement('span');
      relTitle.textContent = 'Relationships' + (relCount ? ' (' + relCount + ')' : '');
      relHeader.appendChild(relTitle);
      relSection.appendChild(relHeader);
      relBody = document.createElement('div'); relBody.className = 'board-rel-body';
      relBody.style.display = relExpanded ? '' : 'none';
      relSection.appendChild(relBody);
      relHeader.onclick = function () {
        relExpanded = !relExpanded;
        relChev.classList.toggle('expanded', relExpanded);
        relBody.style.display = relExpanded ? '' : 'none';
      };
      body.appendChild(relSection);
    }

    var depErrorBox = document.createElement('div'); depErrorBox.id = 'bf-dep-error'; depErrorBox.className = 'board-error-text';
    var otherTasksById = {};
    otherTasks.forEach(function (ot) { otherTasksById[ot.id] = ot; });
    var pendingDeps = isNew ? [] : (dependsOnIndex[t.id] || []).slice();

    function renderDepUI() {
      var select = document.getElementById('bf-dep-select');
      var list = document.getElementById('bf-dep-list');
      if (!select || !list) return;
      select.innerHTML = '<option value="">— Select a task —</option>';
      taskOptions(projectId).forEach(function (o) {
        if (o[0] === t.id || pendingDeps.indexOf(o[0]) > -1) return;
        var opt = document.createElement('option');
        opt.value = o[0];
        opt.textContent = o[1];
        select.appendChild(opt);
      });
      list.innerHTML = '';
      pendingDeps.forEach(function (id) {
        var ot = otherTasksById[id];
        var row = document.createElement('div');
        row.style.cssText = 'display:flex; align-items:center; justify-content:space-between; gap:6px;';
        var name = document.createElement('span');
        name.textContent = ot ? ot.name : ('Task #' + id);
        row.appendChild(name);
        var removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'icon-btn remove';
        removeBtn.title = 'Remove';
        removeBtn.textContent = '×';
        removeBtn.onclick = function () {
          pendingDeps = pendingDeps.filter(function (x) { return x !== id; });
          renderDepUI();
        };
        row.appendChild(removeBtn);
        list.appendChild(row);
      });
    }

    if (!isNew && otherTasks.length) {
      var depField = document.createElement('div'); depField.className = 'board-field';
      var depLabel = document.createElement('label'); depLabel.textContent = 'Depends on';
      depField.appendChild(depLabel);

      var depPicker = document.createElement('div');
      depPicker.style.cssText = 'display:flex; gap:6px; margin-bottom:8px;';
      var depSelect = document.createElement('select');
      depSelect.id = 'bf-dep-select';
      depPicker.appendChild(depSelect);
      var addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'icon-btn add';
      addBtn.title = 'Add';
      addBtn.textContent = '+';
      addBtn.onclick = function () {
        var val = depSelect.value;
        if (!val) return;
        var id = parseInt(val, 10);
        if (pendingDeps.indexOf(id) === -1) pendingDeps.push(id);
        renderDepUI();
      };
      depPicker.appendChild(addBtn);
      depField.appendChild(depPicker);

      var depList = document.createElement('div'); depList.className = 'board-deplist'; depList.id = 'bf-dep-list';
      depField.appendChild(depList);
      depField.appendChild(depErrorBox);
      relBody.appendChild(depField);
      renderDepUI();
    } else {
      relBody.appendChild(depErrorBox);
    }

    var transErrorBox = document.createElement('div'); transErrorBox.id = 'bf-trans-error'; transErrorBox.className = 'board-error-text';
    var pendingTransitions = isNew ? [] : (transitionsFromIndex[t.id] || []).map(function (tr) {
      return { id: tr.id, toTask: tr.to_task, onDate: tr.on_date };
    });
    var editingTransition = null;

    function resetTransForm() {
      editingTransition = null;
      transAddBtn.textContent = '+';
      transAddBtn.title = 'Add';
      transCancelEditBtn.style.display = 'none';
      toSelect.value = '';
      transOnDate.value = t.start_date;
    }

    function renderTransUI() {
      var list = document.getElementById('bf-trans-list');
      if (!list) return;
      list.innerHTML = '';
      pendingTransitions.forEach(function (pt) {
        var ot = taskById[pt.toTask];
        var otProject = ot ? projectById[ot.project] : null;
        var crossProject = otProject && otProject.id !== projectId;
        var row = document.createElement('div');
        row.style.cssText = 'display:flex; align-items:center; justify-content:space-between; gap:6px;' +
          (pt === editingTransition ? ' outline:2px solid var(--line-strong); border-radius:3px; padding:2px 4px;' : '');
        var name = document.createElement('span');
        name.textContent = '→ ' + (ot ? ot.name + (crossProject ? ' [' + otProject.name + ']' : '') : ('Task #' + pt.toTask)) + ' (' + pt.onDate + ')';
        row.appendChild(name);
        var btnGroup = document.createElement('div'); btnGroup.style.cssText = 'display:flex; gap:4px; flex-shrink:0;';
        var editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'icon-btn edit';
        editBtn.title = 'Edit';
        editBtn.textContent = '✎';
        editBtn.onclick = function () {
          editingTransition = pt;
          toSelect.value = pt.toTask;
          transOnDate.value = pt.onDate;
          transAddBtn.textContent = '✓';
          transAddBtn.title = 'Update';
          transCancelEditBtn.style.display = '';
          renderTransUI();
        };
        btnGroup.appendChild(editBtn);
        var removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'icon-btn remove';
        removeBtn.title = 'Remove';
        removeBtn.textContent = '×';
        removeBtn.onclick = function () {
          pendingTransitions = pendingTransitions.filter(function (x) { return x !== pt; });
          if (editingTransition === pt) resetTransForm();
          renderTransUI();
        };
        btnGroup.appendChild(removeBtn);
        row.appendChild(btnGroup);
        list.appendChild(row);
      });
    }

    if (!isNew && transitionTargets.length) {
      var transField = document.createElement('div'); transField.className = 'board-field';
      var transLabel = document.createElement('label'); transLabel.textContent = 'Transitions';
      transField.appendChild(transLabel);

      var transPicker = document.createElement('div');
      transPicker.style.cssText = 'display:flex; flex-direction:column; gap:6px; margin-bottom:8px;';

      var toRow = document.createElement('div'); toRow.style.cssText = 'display:flex; gap:6px;';
      var toSelect = document.createElement('select'); toSelect.id = 'bf-trans-to-task'; toSelect.style.flex = '1';
      var placeholderOpt = document.createElement('option'); placeholderOpt.value = ''; placeholderOpt.textContent = '— Select target task —';
      toSelect.appendChild(placeholderOpt);
      // This project's tasks first, then the other editable projects in the
      // board's order, each in its own group.
      [project].concat(projects.filter(function (p) { return p.id !== projectId && canEdit[p.id]; })).forEach(function (p) {
        var group = document.createElement('optgroup');
        group.label = p.name;
        taskOptions(p.id).forEach(function (o) {
          if (o[0] === t.id) return;
          var opt = document.createElement('option'); opt.value = o[0]; opt.textContent = o[1];
          group.appendChild(opt);
        });
        if (group.children.length) toSelect.appendChild(group);
      });
      toRow.appendChild(toSelect);
      var transAddBtn = document.createElement('button');
      transAddBtn.type = 'button'; transAddBtn.className = 'icon-btn add'; transAddBtn.title = 'Add';
      transAddBtn.textContent = '+';
      transAddBtn.onclick = function () {
        if (!toSelect.value || !transOnDate.value) return;
        if (editingTransition) {
          editingTransition.toTask = parseInt(toSelect.value, 10);
          editingTransition.onDate = transOnDate.value;
        } else {
          pendingTransitions.push({ id: null, toTask: parseInt(toSelect.value, 10), onDate: transOnDate.value });
        }
        resetTransForm();
        renderTransUI();
      };
      toRow.appendChild(transAddBtn);
      var transCancelEditBtn = document.createElement('button');
      transCancelEditBtn.type = 'button'; transCancelEditBtn.className = 'icon-btn cancel'; transCancelEditBtn.title = 'Cancel'; transCancelEditBtn.style.display = 'none';
      transCancelEditBtn.textContent = '×';
      transCancelEditBtn.onclick = function () {
        resetTransForm();
        renderTransUI();
      };
      toRow.appendChild(transCancelEditBtn);
      transPicker.appendChild(toRow);

      var onDateRow = document.createElement('div'); onDateRow.style.cssText = 'display:flex; gap:6px; align-items:center;';
      var onDateLabel = document.createElement('span'); onDateLabel.style.cssText = 'font-size:11px; color:var(--ink-soft); width:32px; flex-shrink:0;'; onDateLabel.textContent = 'On';
      var transOnDate = document.createElement('input'); transOnDate.type = 'date'; transOnDate.value = t.start_date; transOnDate.style.flex = '1';
      onDateRow.appendChild(onDateLabel); onDateRow.appendChild(transOnDate);
      transPicker.appendChild(onDateRow);
      transField.appendChild(transPicker);

      var transList = document.createElement('div'); transList.className = 'board-deplist'; transList.id = 'bf-trans-list';
      transField.appendChild(transList);
      transField.appendChild(transErrorBox);
      relBody.appendChild(transField);
      renderTransUI();
    } else {
      relBody.appendChild(transErrorBox);
    }

    var errorBox = document.createElement('div'); errorBox.id = 'bf-error'; errorBox.className = 'board-error-text';
    body.appendChild(errorBox);

    var foot = document.getElementById('board-drawer-foot');
    foot.innerHTML = '';

    if (!editable) {
      Array.prototype.forEach.call(body.querySelectorAll('input, select'), function (el) { el.disabled = true; });
      var cancelOnly = document.createElement('button'); cancelOnly.className = 'btn secondary'; cancelOnly.textContent = 'Close';
      cancelOnly.onclick = closeDrawer;
      foot.appendChild(cancelOnly);
      openDrawer();
      return;
    }

    var saveBtn = document.createElement('button'); saveBtn.className = 'btn'; saveBtn.textContent = 'Save';
    saveBtn.onclick = function () { saveForm(form, true); };
    foot.appendChild(saveBtn);

    var form = openForm = {
      key: formKey('task', t.id),
      item: t,
      errorBox: errorBox,
      refresh: refreshMoneyCheck,
      reopen: function (saved) { openTaskDrawer(saved.id, projectId); },
      read: function () {
        var name = document.getElementById('bf-name').value.trim();
        var amountEl = document.getElementById('bf-budget'), budget = parseMoney(amountEl.value);
        if (budget === null) return { name: name, error: 'Enter the funding amount as a number, like 25000, $25,000 or 25k.', field: amountEl };
        var parentVal = document.getElementById('bf-parent').value;
        var assigneeVal = document.getElementById('bf-assignee').value;
        var values = {
          project: projectId,
          name: name || t.name || 'Untitled task',
          parent: parentVal ? parseInt(parentVal, 10) : null,
          assignee: assigneeVal ? parseInt(assigneeVal, 10) : null,
          budget: budget,
          color: color.value(),
        };
        // Otherwise the buttons show its subtasks' type, not its own.
        if (!fundingType.follows()) values.funding_type = fundingType();
        if (!hasKids) {
          var startEl = document.getElementById('bf-start'), endEl = document.getElementById('bf-end');
          if (!startEl.value || !endEl.value) return { name: name, error: 'Enter both a start and an end date.', field: startEl.value ? endEl : startEl };
          if (endEl.value < startEl.value) return { name: name, error: 'The end date can\'t be before the start date.', field: endEl };
          values.start_date = startEl.value;
          values.duration = dayDiff(parseDate(startEl.value), parseDate(endEl.value));
          values.status = document.getElementById('bf-status').value;
        }
        return { name: name || t.name, values: values };
      },
      linksUnsaved: function () {
        var deps = dependsOnIndex[t.id] || [], trans = transitionsFromIndex[t.id] || [];
        return pendingDeps.length !== deps.length || pendingDeps.some(function (id) { return deps.indexOf(id) === -1; }) ||
          pendingTransitions.length !== trans.length || pendingTransitions.some(function (pt) {
            return !trans.some(function (tr) { return tr.id === pt.id && tr.to_task === pt.toTask && tr.on_date === pt.onDate; });
          });
      },
      // The task first, then its relationships. `ok` is false if one of those
      // was refused: it's been put back, with the reason under its list.
      send: function (values, skipLinks) {
        depErrorBox.textContent = transErrorBox.textContent = '';
        var saving = isNew ? Api.createTask(values) : (values ? Api.updateTask(t.id, values) : Promise.resolve(t));
        return saving.then(function (saved) {
          if (isNew) tasks.push(saved); else Object.assign(t, saved);
          rebuildIndexes();
          if (skipLinks) return { saved: saved, ok: true };
          return Promise.all([saveDependencyChanges(saved.id), saveTransitionChanges(saved.id)]).then(function (oks) {
            return { saved: saved, ok: oks[0] && oks[1] };
          });
        });
      },
    };
    // The form may have been replaced by the time a relationship is refused.
    function linkError(box, message, redraw) {
      if (openForm !== form) { showToast('“' + t.name + '”: ' + message); return; }
      if (redraw) redraw();
      box.textContent = message;
    }

    // Reconciles the drawer's pending "Depends on" list (pendingDeps, an
    // array of predecessor task ids) against the server: diffs it against
    // the task's current dependsOnIndex entry to find added/removed
    // predecessors, then fires create/delete calls for just the diff (not a
    // full replace). On a per-item failure, that item is rolled back out of
    // pendingDeps and the UI re-rendered so the drawer reflects only what
    // actually saved; returns false (via allOk) if anything failed, which
    // the caller uses to decide whether to keep the drawer open.
    function saveDependencyChanges(taskId) {
      if (isNew || !otherTasks.length) return Promise.resolve(true);
      var current = (dependsOnIndex[taskId] || []).slice();
      var toAdd = pendingDeps.filter(function (id) { return current.indexOf(id) === -1; });
      var toRemove = current.filter(function (id) { return pendingDeps.indexOf(id) === -1; });
      var linkByPair = {};
      links.forEach(function (l) { linkByPair[l.predecessor + '>' + l.successor] = l; });

      var allOk = true;
      var ops = [];
      toAdd.forEach(function (predId) {
        ops.push(
          Api.createLink({ project: projectId, predecessor: predId, successor: taskId, link_type: 'finish_to_start', lag: 0 })
            .then(function (link) { links.push(link); })
            .catch(function (err) {
              allOk = false;
              pendingDeps = pendingDeps.filter(function (x) { return x !== predId; });
              linkError(depErrorBox, 'Could not link: ' + err.message, renderDepUI);
            })
        );
      });
      toRemove.forEach(function (predId) {
        var link = linkByPair[predId + '>' + taskId];
        if (!link) return;
        ops.push(
          Api.deleteLink(link.id).then(function () {
            links = links.filter(function (l) { return l.id !== link.id; });
          }).catch(function (err) {
            allOk = false;
            linkError(depErrorBox, 'Could not remove link: ' + err.message);
          })
        );
      });
      return Promise.all(ops).then(function () { rebuildIndexes(); return allOk; });
    }

    // Same create/update/delete diff-and-reconcile pattern as
    // saveDependencyChanges, but for pendingTransitions — and unlike
    // dependencies, transitions can be *edited* in place (a pending item
    // with an id whose toTask/onDate changed vs. the original is sent as an
    // update rather than a delete+create).
    function saveTransitionChanges(taskId) {
      if (isNew || !transitionTargets.length) return Promise.resolve(true);
      var originalById = {};
      (transitionsFromIndex[taskId] || []).forEach(function (tr) { originalById[tr.id] = tr; });
      var keptIds = pendingTransitions.filter(function (pt) { return pt.id; }).map(function (pt) { return pt.id; });
      var toDeleteIds = Object.keys(originalById).map(Number).filter(function (id) { return keptIds.indexOf(id) === -1; });
      var toCreate = pendingTransitions.filter(function (pt) { return !pt.id; });
      var toUpdate = pendingTransitions.filter(function (pt) {
        var orig = pt.id ? originalById[pt.id] : null;
        return orig && (orig.to_task !== pt.toTask || orig.on_date !== pt.onDate);
      });

      var allOk = true;
      var ops = [];
      toCreate.forEach(function (pt) {
        ops.push(
          Api.createTransition({ project: projectId, from_task: taskId, to_task: pt.toTask, on_date: pt.onDate })
            .then(function (tr) { transitions.push(tr); pt.id = tr.id; }) // the form may stay open
            .catch(function (err) {
              allOk = false;
              pendingTransitions = pendingTransitions.filter(function (x) { return x !== pt; });
              linkError(transErrorBox, 'Could not add transition: ' + err.message, renderTransUI);
            })
        );
      });
      toUpdate.forEach(function (pt) {
        ops.push(
          Api.updateTransition(pt.id, { to_task: pt.toTask, on_date: pt.onDate })
            .then(function (tr) {
              transitions = transitions.filter(function (x) { return x.id !== pt.id; });
              transitions.push(tr);
            })
            .catch(function (err) {
              allOk = false;
              linkError(transErrorBox, 'Could not update transition: ' + err.message);
            })
        );
      });
      toDeleteIds.forEach(function (id) {
        ops.push(
          Api.deleteTransition(id).then(function () {
            transitions = transitions.filter(function (tr) { return tr.id !== id; });
          }).catch(function (err) {
            allOk = false;
            linkError(transErrorBox, 'Could not remove transition: ' + err.message);
          })
        );
      });
      return Promise.all(ops).then(function () { rebuildIndexes(); return allOk; });
    }

    if (!isNew) {
      var delBtn = document.createElement('button'); delBtn.className = 'btn danger';
      var descCount = descendantIds(t.id).length;
      delBtn.textContent = descCount ? 'Delete (+' + descCount + ' subtask' + (descCount === 1 ? '' : 's') + ')' : 'Delete';
      delBtn.onclick = function () {
        openDeletePopup(t.name, descCount ? descCount + ' subtask' + (descCount === 1 ? '' : 's') + ' and everything on them' : '', delBtn.getBoundingClientRect(), deleteTask);
      };
      var deleteTask = function () {
        return Api.deleteTask(t.id).then(function () {
          var toDelete = [t.id].concat(descendantIds(t.id));
          tasks = tasks.filter(function (x) { return toDelete.indexOf(x.id) === -1; });
          links = links.filter(function (l) { return toDelete.indexOf(l.predecessor) === -1 && toDelete.indexOf(l.successor) === -1; });
          transitions = transitions.filter(function (tr) { return toDelete.indexOf(tr.from_task) === -1 && toDelete.indexOf(tr.to_task) === -1; });
          markers = markers.filter(function (m) { return toDelete.indexOf(m.task) === -1; });
          rebuildIndexes();
          computeRange();
          closeDrawer();
          render();
        });
      };
      foot.appendChild(delBtn);
    }
    var cancelBtn = document.createElement('button'); cancelBtn.className = 'btn secondary'; cancelBtn.textContent = 'Cancel';
    cancelBtn.onclick = closeDrawer;
    foot.appendChild(cancelBtn);

    openDrawer();
  }

  /* ============ quick popup ============ */
  // Small form that floats beside whatever was clicked. Used to add something
  // under a task (openAddPopup) and to edit a marker (openMarkerPopup). Only
  // one is open at a time; Escape or a click elsewhere closes it. Clicking
  // elsewhere also saves what was entered; Escape drops it.
  var popup = null;
  function closePopup() {
    if (!popup) return;
    var closing = popup;
    popup.remove();
    popup = null;
    document.removeEventListener('mousedown', onPopupOutsideClick, true);
    if (closing.onClosed) closing.onClosed();
  }
  function onPopupOutsideClick(e) {
    if (!popup || popup.contains(e.target)) return;
    if (popup.leave && !popup.leave()) {
      // Nor should the click do anything, as that could replace the popup.
      e.preventDefault(); e.stopPropagation();
      var drop = function (c) { c.preventDefault(); c.stopPropagation(); };
      window.addEventListener('click', drop, true);
      window.addEventListener('mouseup', function () { setTimeout(function () { window.removeEventListener('click', drop, true); }, 50); }, { capture: true, once: true });
      return;
    }
    closePopup();
  }

  // opts: key (of the item being edited, for keepFailed), title, name, types ([value, label, symbol, color] list), type,
  // date, dates ({ start, end }, shown instead of date for a task), submitLabel,
  // nameRequired, onSubmit(values) -> Promise, unsaved(values) = whether
  // there's something to save when it's clicked away, extras [{label, danger,
  // onClick(values) -> Promise or nothing}].
  // `at` is the clicked element's bounding rect, taken before any re-render.
  function openPopup(at, opts) {
    closePopup();
    var form = popup = document.createElement('form');
    form.className = 'board-popup';
    form.setAttribute('role', 'dialog');
    form.setAttribute('aria-label', opts.title);
    var title = document.createElement('div'); title.className = 'title'; title.textContent = opts.title;
    form.appendChild(title);

    var nameInput = document.createElement('input');
    nameInput.type = 'text'; nameInput.maxLength = 255; nameInput.placeholder = 'Name'; nameInput.value = opts.name || '';
    nameInput.setAttribute('aria-label', 'Name');
    form.appendChild(nameInput);

    var type = opts.type;
    var typeWrap = document.createElement('div'); typeWrap.className = 'types';
    opts.types.forEach(function (def) {
      var b = document.createElement('button'); b.type = 'button';
      var sym = document.createElement('span'); sym.textContent = def[2]; sym.style.color = def[3];
      b.appendChild(sym);
      b.appendChild(document.createTextNode(def[1]));
      b.setAttribute('aria-pressed', String(def[0] === type));
      b.onclick = function () {
        type = def[0];
        Array.prototype.forEach.call(typeWrap.children, function (el) { el.setAttribute('aria-pressed', String(el === b)); });
        showDates();
        nameInput.focus();
      };
      typeWrap.appendChild(b);
    });
    form.appendChild(typeWrap);

    var dateRow = document.createElement('div'); dateRow.className = 'dates';
    function dateField(label, value) {
      var wrap = document.createElement('label'); wrap.textContent = label;
      var input = document.createElement('input'); input.type = 'date'; input.required = true; input.value = value;
      wrap.appendChild(input);
      dateRow.appendChild(wrap);
      return input;
    }
    var startInput = opts.dates && dateField('Start', opts.dates.start), endInput = opts.dates && dateField('End', opts.dates.end);
    var dateInput = dateField('Date', opts.date);
    // Hidden fields are also disabled, so the form doesn't check them.
    function showDates() {
      var span = !!opts.dates && type === 'task';
      [[startInput, span], [endInput, span], [dateInput, !span]].forEach(function (f) {
        if (f[0]) { f[0].parentElement.hidden = !f[1]; f[0].disabled = !f[1]; }
      });
    }
    function checkOrder() {
      endInput.setCustomValidity(endInput.value && endInput.value < startInput.value ? 'The end date can\'t be before the start date.' : '');
    }
    if (opts.dates) { startInput.addEventListener('input', checkOrder); endInput.addEventListener('input', checkOrder); }
    showDates();
    form.appendChild(dateRow);

    var errorBox = document.createElement('div'); errorBox.className = 'board-error-text';
    var foot = document.createElement('div'); foot.className = 'foot';
    function values() { return { name: nameInput.value.trim(), type: type, date: dateInput.value, start: startInput && startInput.value, end: endInput && endInput.value }; }
    // Runs an action with the buttons locked, so it can't be sent twice.
    function run(action) {
      if (form.dataset.busy) return;
      var result = action(values());
      if (!result) return;
      form.dataset.busy = '1';
      errorBox.textContent = '';
      result.then(function () { if (popup === form) closePopup(); }).catch(function (err) {
        delete form.dataset.busy;
        errorBox.textContent = err.message;
      });
    }
    var submit = document.createElement('button'); submit.type = 'submit'; submit.className = 'btn'; submit.textContent = opts.submitLabel;
    foot.appendChild(submit);
    (opts.extras || []).forEach(function (x) {
      var b = document.createElement('button'); b.type = 'button'; b.className = 'btn ' + (x.danger ? 'danger' : 'secondary'); b.textContent = x.label;
      b.onclick = function () { run(x.onClick); };
      foot.appendChild(b);
    });
    form.appendChild(foot);
    form.appendChild(errorBox);
    form.onsubmit = function (e) {
      e.preventDefault();
      if (opts.nameRequired && !values().name) { nameInput.focus(); return; }
      run(opts.onSubmit);
    };
    form.onkeydown = function (e) { if (e.key === 'Escape' && !e.isComposing) closePopup(); };
    // Saves without the button. The popup is on its way out, so toasts report it.
    // Returns false, for the popup to stay open, if a date is wrong.
    form.unsaved = function () { return !form.dataset.busy && opts.unsaved(values()); };
    form.leave = function () {
      var v = values();
      if (form.dataset.busy || !opts.unsaved(v)) return true;
      if (!form.checkValidity()) {
        showToast('Not saved yet. ' + (endInput && endInput.validity.customError ? endInput.validationMessage : 'Enter a full date.') + ' Or press Escape to drop it.');
        return false;
      }
      form.dataset.busy = '1';
      opts.onSubmit(v).then(function () { showToast('Saved “' + v.name + '”', true); }, function (err) {
        delete form.dataset.busy;
        keepFailed(opts.key || null, v.name, v, opts.onSubmit);
        showToast('Couldn\'t save “' + v.name + '”: ' + err.message);
      });
      return true;
    };

    placePopup(form, at);
    nameInput.focus();
  }

  // Shows a popup beside `at`, kept within the window.
  function placePopup(form, at) {
    // Inside #board-app so the theme's CSS variables apply.
    document.getElementById('board-app').appendChild(form);
    var w = form.offsetWidth, h = form.offsetHeight, gap = 8;
    var left = at.right + gap;
    if (left + w > window.innerWidth - gap) left = at.left - gap - w;
    form.style.left = Math.max(gap, Math.min(left, window.innerWidth - w - gap)) + 'px';
    form.style.top = Math.max(gap, Math.min(at.top - gap, window.innerHeight - h - gap)) + 'px';
    document.addEventListener('mousedown', onPopupOutsideClick, true);
  }

  // Popup asking to confirm something. `o` has a title, an optional list of
  // `lines` ([label, value]), a hint, the text of the confirm button (`action`),
  // `danger` for something destructive, and `onConfirm`, which returns a promise;
  // if that fails, the popup stays open with the error. `onClosed` (optional)
  // runs whenever it closes, confirmed or not.
  function openConfirmPopup(at, o) {
    closePopup();
    var form = popup = document.createElement('form');
    form.onClosed = o.onClosed;
    form.className = 'board-popup';
    form.setAttribute('role', o.danger ? 'alertdialog' : 'dialog');
    form.setAttribute('aria-label', o.title);
    var title = document.createElement('div'); title.className = 'title'; title.textContent = o.title;
    form.appendChild(title);
    if (o.lines) {
      var list = document.createElement('div'); list.className = 'roll-up-list';
      o.lines.forEach(function (pair) {
        var line = document.createElement('div');
        var label = document.createElement('span'); label.textContent = label.title = pair[0];
        var value = document.createElement('span'); value.textContent = pair[1];
        line.appendChild(label); line.appendChild(value);
        list.appendChild(line);
      });
      form.appendChild(list);
    }
    var hint = document.createElement('div'); hint.className = 'hint'; hint.textContent = o.hint;
    form.appendChild(hint);
    var foot = document.createElement('div'); foot.className = 'foot';
    var go = document.createElement('button'); go.type = 'submit'; go.className = 'btn' + (o.danger ? ' danger' : ''); go.textContent = o.action;
    var cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn secondary'; cancel.textContent = 'Cancel'; cancel.onclick = closePopup;
    foot.appendChild(go); foot.appendChild(cancel);
    form.appendChild(foot);
    var errorBox = document.createElement('div'); errorBox.className = 'board-error-text';
    form.appendChild(errorBox);
    form.onkeydown = function (e) { if (e.key === 'Escape') closePopup(); };
    form.onsubmit = function (e) {
      e.preventDefault();
      if (go.disabled) return;
      go.disabled = true;
      o.onConfirm().then(function () { if (popup === form) closePopup(); }, function (err) {
        go.disabled = false;
        errorBox.textContent = err.message;
      });
    };
    placePopup(form, at);
    (o.danger ? cancel : go).focus(); // so a stray Enter doesn't delete
  }

  // Asks before deleting a project or task. `contents` says what goes with it,
  // e.g. "3 subtasks and everything on them" ('' if nothing).
  function openDeletePopup(name, contents, at, onConfirm) {
    openConfirmPopup(at, {
      title: 'Delete “' + name + '”?',
      hint: (contents ? 'This also deletes its ' + contents + '. ' : '') + 'It can\'t be undone.',
      action: 'Delete',
      danger: true,
      onConfirm: onConfirm,
    });
  }

  // Confirms and then rolls up the given fundingWarnings: clears each one's own
  // amount, so it's simply the sum of its tasks from then on. Totals don't
  // change, since they already used the tasks wherever those exceeded the amount.
  function openRollUpPopup(warnings, at) {
    var one = warnings.length === 1;
    openConfirmPopup(at, {
      title: 'Roll up funding from tasks',
      lines: warnings.map(function (w) { return [w.name, fmtBudget(w.amount) + ' → ' + fmtBudget(w.sum)]; }),
      hint: (one ? 'It' : 'They') + ' will follow the tasks underneath from now on. Totals stay the same.',
      action: one ? 'Roll up' : 'Roll up all ' + warnings.length,
      onConfirm: function () {
        var failure = null;
        // Each save stands alone, so one failing doesn't hide the ones that worked.
        return Promise.all(warnings.map(function (w) {
          return w.clear().catch(function (err) { failure = err; });
        })).then(function () {
          render();
          if (failure) throw failure;
        });
      },
    });
  }

  // Confirms and then moves a project's own dates out to cover its tasks.
  function openStretchPopup(p, dates, at) {
    var own = projectOwnDates(p);
    openConfirmPopup(at, {
      title: 'Stretch “' + p.name + '” to fit its tasks',
      lines: [['Start', fmtChange(own.start, dates.start)], ['End', fmtChange(own.end, dates.end)]],
      hint: 'Only the project\'s dates change, not its tasks.',
      action: 'Stretch to fit',
      onConfirm: function () {
        return Api.updateProject(p.id, { start_date: fmtDate(dates.start), end_date: fmtDate(dates.end) }).then(function (saved) {
          Object.assign(p, saved);
          syncOpenForm(formKey('project', p.id), { 'bf-start': saved.start_date, 'bf-end': saved.end_date });
          computeRange();
          render();
        });
      },
    });
  }
  function fmtLong(d) { return fmtShort(d) + ', ' + d.getUTCFullYear(); }
  function fmtChange(from, to) { return from.getTime() === to.getTime() ? fmtLong(from) : fmtLong(from) + ' → ' + fmtLong(to); }

  function markerTypeOptions() {
    return Object.keys(MARKER_TYPES).map(function (key) {
      var def = MARKER_TYPES[key];
      return [key, def.label, def.symbol, def.color];
    });
  }

  // Default dates for something added under `parent`: as close to today as
  // possible without stretching the parent's bar. The first subtask of a task
  // takes over its exact dates, since the parent's dates then roll up from it.
  function defaultDatesUnder(parent) {
    var range = taskRange(parent.id);
    var dates = datesWithin(range, isLeaf(parent.id) ? Infinity : 14);
    dates.markerDate = clampDate(TODAY, range.start, range.end);
    return dates;
  }
  // The same for something added straight under a project.
  function defaultDatesInProject(p) {
    var own = projectOwnDates(p), range = projectDates(p);
    var dates = own ? datesWithin(own, 14) : { start: TODAY, duration: 14 };
    dates.markerDate = range ? clampDate(TODAY, range.start, range.end) : TODAY;
    return dates;
  }
  function clampDate(d, lo, hi) { return d < lo ? lo : (d > hi ? hi : d); }
  // A start and duration of at most `days`, inside `range` and as close to today
  // as that allows.
  function datesWithin(range, days) {
    var duration = Math.min(days, Math.max(dayDiff(range.start, range.end), 0));
    return { start: clampDate(TODAY, range.start, addDays(range.end, -duration)), duration: duration };
  }

  // Popup for a row's "+": a name, what kind of thing it is, and its dates.
  // `parent` is the task to add it under, or null to add it straight under the project.
  function openAddPopup(parent, project, at) {
    var dates = parent ? defaultDatesUnder(parent) : defaultDatesInProject(project);
    var parentId = parent ? parent.id : null;
    openPopup(at, {
      title: 'Add under “' + (parent || project).name + '”',
      types: [['task', 'Task', '▬', parent ? taskColor(parent) : projectColor(project)]].concat(markerTypeOptions()),
      type: 'task',
      nameRequired: true,
      submitLabel: 'Add',
      unsaved: function (v) { return !!v.name; },
      dates: { start: fmtDate(dates.start), end: fmtDate(addDays(dates.start, dates.duration)) },
      date: fmtDate(dates.markerDate),
      onSubmit: function (v) {
        var create = v.type === 'task'
          ? Api.createTask({ project: project.id, parent: parentId, name: v.name, start_date: v.start, duration: dayDiff(parseDate(v.start), parseDate(v.end)) })
              .then(function (task) { tasks.push(task); focusedTaskId = task.id; return '[data-task-id="' + task.id + '"]'; })
          : Api.createMarker({ project: project.id, task: parentId, marker_type: v.type, on_date: v.date, description: v.name })
              .then(function (m) { markers.push(m); focusedMarkerId = m.id; return '[data-marker-id="' + m.id + '"]'; });
        return create.then(whenReleased).then(function (selector) {
          // A task's markers show without expanding it; a project's rows don't.
          if (!parent || v.type === 'task') { state.expanded[parent ? parent.id : 'p' + project.id] = true; state.collapseLevel = null; }
          rebuildIndexes();
          computeRange();
          render();
          var row = document.querySelector('.board-row-label' + selector);
          if (row) row.scrollIntoView({ block: 'nearest' });
        });
      },
      extras: [{ label: 'More options…', onClick: function (v) {
        closePopup();
        openTaskDrawer(null, project.id, parentId);
        document.getElementById('bf-name').value = v.name;
        document.getElementById('bf-start').value = v.start;
        document.getElementById('bf-end').value = v.end;
      } }],
    });
  }

  // Highlights a clicked marker, brings its date into view, and opens its popup.
  function selectMarker(m, el) {
    var at = el.getBoundingClientRect();
    focusedMarkerId = m.id;
    render();
    var ts = document.getElementById('board-timeline-scroll');
    var x = xFor(parseDate(m.on_date));
    if (el.classList.contains('board-row-bg')) {
      // A row's background is as wide as the timeline; use its visible part.
      var view = ts.getBoundingClientRect();
      at = { left: view.left, right: view.left, top: at.top };
    }
    if (x < ts.scrollLeft || x > ts.scrollLeft + ts.clientWidth) ts.scrollLeft = x - ts.clientWidth / 2;
    openMarkerPopup(m, at);
  }

  // Popup to rename, retype, re-date or delete a marker.
  function openMarkerPopup(m, at) {
    if (!canEdit[m.project]) { openMarkerDetails(m); return; }
    function refresh() { rebuildIndexes(); computeRange(); render(); }
    openPopup(at, {
      key: 'marker' + m.id,
      title: MARKER_TYPES[m.marker_type].label + ' on “' + markerOwner(m).name + '”',
      name: m.description,
      types: markerTypeOptions(),
      type: m.marker_type,
      date: m.on_date,
      submitLabel: 'Save',
      unsaved: function (v) { return v.type !== m.marker_type || v.date !== m.on_date || v.name !== (m.description || ''); },
      onSubmit: function (v) {
        // Set straight away, in case the same marker is opened again before it's saved.
        var values = { marker_type: v.type, on_date: v.date, description: v.name };
        var before = { marker_type: m.marker_type, on_date: m.on_date, description: m.description };
        Object.assign(m, values);
        return Api.updateMarker(m.id, values).then(whenReleased)
          .then(function (saved) { Object.assign(m, saved); dropFailed('marker' + m.id, v); refresh(); }, function (err) { Object.assign(m, before); throw err; });
      },
      extras: [{ label: 'Delete', danger: true, onClick: function () {
        return Api.deleteMarker(m.id).then(function () {
          markers = markers.filter(function (x) { return x.id !== m.id; });
          refresh();
        });
      } }],
    });
  }

  function nextProjectColor() { return PROJECT_COLORS[projects.length % PROJECT_COLORS.length]; }

  // Dates a new project starts with, so it has a bar on the timeline straight away.
  function newProjectDates() {
    return { start_date: fmtDate(TODAY), end_date: fmtDate(addDays(TODAY, 30)) };
  }
  // Shared by the drawer form and the quick-add row; callers re-render afterwards.
  function createProject(payload) {
    return Api.createProject(payload).then(function (saved) {
      projects.unshift(saved); // the API lists new ones first; match it so the row doesn't move on reload
      canEdit[saved.id] = true; // you own what you create
      rebuildIndexes();
      return saved;
    });
  }

  // Opens the drawer as a create-or-edit form for a project (projectId null
  // = create).
  function openProjectDrawer(projectId) {
    var isNew = !projectId;
    openForm = null; // a form that was already open has saved itself by now
    setMoneyDraft(null);
    drawer.dataset.editing = formKey('project', projectId);
    var p = isNew
      ? Object.assign({ id: null, name: '', color: nextProjectColor(), status: 'active', own_budget: 0, funding_type: 'allocated' }, newProjectDates())
      : projectById[projectId];
    var hasTasks = !isNew && topLevelTasks(p.id).length > 0;
    document.getElementById('board-drawer-title').textContent = isNew ? 'New project' : 'Edit project';
    var body = document.getElementById('board-drawer-body');
    body.innerHTML = '';
    body.appendChild(fieldText('Name', 'bf-pname', p.name));
    body.appendChild(fieldSelect('Section', 'bf-section', p.section || '', SECTIONS.map(function (s) { return [s.key, s.label]; })));
    var row2 = document.createElement('div'); row2.className = 'board-row2';
    row2.appendChild(fieldDate('Start', 'bf-start', p.start_date || ''));
    row2.appendChild(fieldDate('End', 'bf-end', p.end_date || ''));
    body.appendChild(row2);
    var dateCheck = document.createElement('div'); dateCheck.className = 'board-money-check';
    dateCheck.setAttribute('aria-live', 'polite');
    body.appendChild(dateCheck);
    var startInput = row2.querySelector('#bf-start'), endInput = row2.querySelector('#bf-end');
    function setDates(start, end) { startInput.value = start; endInput.value = end; refreshDateCheck(); }
    function refreshDateCheck() {
      dateCheck.innerHTML = '';
      var span = hasTasks ? projectTasksDates(p.id) : null;
      if (!startInput.value && !endInput.value) {
        checkLine(dateCheck, span ? 'Blank, so these follow its tasks: ' + fmtLong(span.start) + ' → ' + fmtLong(span.end) + '.'
          : 'Without dates, the project has no bar on the chart until it has tasks.');
        return;
      }
      if (!startInput.value || !endInput.value) return; // still being filled in; checked on save
      var fit = hasTasks ? stretchedDates({ start: parseDate(startInput.value), end: parseDate(endInput.value) }, p.id) : null;
      if (fit) {
        checkLine(dateCheck, 'Its tasks run ' + fmtLong(span.start) + ' → ' + fmtLong(span.end) + ', outside these dates.', true);
        checkButton(dateCheck, 'Stretch to fit', function () { setDates(fmtDate(fit.start), fmtDate(fit.end)); });
      }
      if (span) checkButton(dateCheck, 'Clear, and follow the tasks', function () { setDates('', ''); });
    }
    startInput.addEventListener('input', refreshDateCheck);
    endInput.addEventListener('input', refreshDateCheck);
    refreshDateCheck();
    body.appendChild(fieldSelect('Status', 'bf-pstatus', p.status, [['active', 'Active'], ['on_hold', 'On hold'], ['completed', 'Completed'], ['archived', 'Archived']]));

    var funding = fieldFunding(p.own_budget, p.funding_type, p.color);
    body.appendChild(funding);
    var moneyCheck = document.createElement('div'); moneyCheck.className = 'board-money-check';
    moneyCheck.setAttribute('aria-live', 'polite');
    body.appendChild(moneyCheck);
    var fundingType = setUpFundingTypes(funding, p.funding_type, hasTasks ? {
      name: p.name, noun: 'tasks', refresh: refreshMoneyCheck,
      ids: function () { return tasks.filter(function (t) { return t.project === p.id; }).map(function (t) { return t.id; }); },
      money: function () { return projectTasksMoney(p.id); },
    } : null);
    function refreshMoneyCheck() {
      var amount = parseMoney(document.getElementById('bf-budget').value);
      moneyCheck.innerHTML = '';
      if (amount === null || !hasTasks) return;
      var type = fundingType();
      var below = projectTasksMoney(p.id);
      checkAgainstTasks(moneyCheck, amount, type, below, 'tasks', onFundingChange);
      moneyCheck.insertAdjacentHTML('beforeend', moneyTableHTML(withOwnMoney(below, amount, type)));
    }
    // Any change here also updates the project's totals on the board.
    function onFundingChange() {
      var amount = parseMoney(document.getElementById('bf-budget').value);
      setMoneyDraft(isNew || amount === null ? null : {
        key: formKey('project', p.id), amount: amount, type: fundingType(),
      });
      refreshMoneyCheck();
    }
    funding.addEventListener('input', onFundingChange); // the amount and the radio buttons
    refreshMoneyCheck();

    var color = fieldColor(p.color, null, function (c) { funding.style.setProperty('--bar-color', c); });
    body.appendChild(color.field);

    if (!isNew) {
      var ownerInfo = document.createElement('div'); ownerInfo.className = 'board-field';
      ownerInfo.innerHTML = '<label>Owner</label><div style="font-size:12.5px;padding:7px 0;">' + escapeHtml(p.owner_name) +
        ' &middot; <a href="' + window.BOARD_PROJECT_SETTINGS_URL_TEMPLATE.replace('/0/', '/' + p.id + '/') + '">Manage members / settings →</a></div>';
      body.appendChild(ownerInfo);
    }

    var errorBox = document.createElement('div'); errorBox.id = 'bf-perror'; errorBox.className = 'board-error-text';
    body.appendChild(errorBox);

    var foot = document.getElementById('board-drawer-foot');
    foot.innerHTML = '';
    var saveBtn = document.createElement('button'); saveBtn.className = 'btn'; saveBtn.textContent = 'Save';
    saveBtn.onclick = function () { saveForm(openForm, true); };
    foot.appendChild(saveBtn);

    openForm = {
      key: formKey('project', p.id),
      item: p,
      errorBox: errorBox,
      refresh: function () { refreshDateCheck(); refreshMoneyCheck(); },
      reopen: function (saved) { openProjectDrawer(saved.id); },
      read: function () {
        var name = document.getElementById('bf-pname').value.trim();
        var amountEl = document.getElementById('bf-budget'), amount = parseMoney(amountEl.value);
        // validity.badInput: a half-typed date reads as blank, but isn't
        var dateError = startInput.validity.badInput || endInput.validity.badInput || !startInput.value !== !endInput.value
          ? 'Enter both a start and an end date, or leave both blank.'
          : (endInput.value < startInput.value ? 'The end date can\'t be before the start date.' : '');
        if (dateError) return { name: name, error: dateError, field: startInput };
        if (amount === null) return { name: name, error: 'Enter the funding amount as a number, like 25000, $25,000 or 25k.', field: amountEl };
        var values = {
          name: name || p.name || 'Untitled project',
          section: document.getElementById('bf-section').value,
          status: document.getElementById('bf-pstatus').value,
          color: color.value(),
          start_date: startInput.value || null,
          end_date: endInput.value || null,
          own_budget: amount,
        };
        // Otherwise the buttons show its tasks' type, not its own.
        if (!fundingType.follows()) values.funding_type = fundingType();
        return { name: name || p.name, values: values };
      },
      send: function (values) {
        if (isNew) return createProject(values).then(function (saved) { return { saved: saved, ok: true }; });
        return (values ? Api.updateProject(p.id, values) : Promise.resolve(p)).then(function (saved) {
          Object.assign(p, saved);
          rebuildIndexes();
          return { saved: saved, ok: true };
        });
      },
    };

    if (!isNew) {
      var delBtn = document.createElement('button'); delBtn.className = 'btn danger'; delBtn.textContent = 'Delete project';
      delBtn.onclick = function () {
        var taskCount = tasks.filter(function (t) { return t.project === p.id; }).length;
        var contents = taskCount ? taskCount + ' task' + (taskCount === 1 ? '' : 's') + ' and everything on them' : '';
        if ((markersByProject[p.id] || []).length) contents += (contents ? ', and the project\'s own ' : '') + 'milestones, key events, decision points and demonstrations';
        openDeletePopup(p.name, contents, delBtn.getBoundingClientRect(), deleteProject);
      };
      var deleteProject = function () {
        return Api.deleteProject(p.id).then(function () {
          projects = projects.filter(function (x) { return x.id !== p.id; });
          tasks = tasks.filter(function (x) { return x.project !== p.id; });
          links = links.filter(function (l) { return l.project !== p.id; });
          transitions = transitions.filter(function (tr) { return tr.project !== p.id; });
          markers = markers.filter(function (m) { return m.project !== p.id; });
          rebuildIndexes();
          state.view = 'portfolio';
          computeRange();
          closeDrawer();
          render();
        });
      };
      foot.appendChild(delBtn);
    }
    var cancelBtn = document.createElement('button'); cancelBtn.className = 'btn secondary'; cancelBtn.textContent = 'Cancel';
    cancelBtn.onclick = closeDrawer;
    foot.appendChild(cancelBtn);

    openDrawer();
  }

  /* ============ snapshot ============ */
  // Lazily loads the html2canvas library from a CDN (this is the one
  // external dependency the board pulls in, and only on demand when the
  // user actually clicks "Snapshot PNG" — it's not needed for normal use,
  // so it isn't loaded up front). No-ops if already loaded.
  function ensureHtml2Canvas(cb) {
    if (window.html2canvas) { cb(); return; }
    var s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js';
    s.onload = cb;
    s.onerror = function () { showToast('Could not load the snapshot library — check your network connection.'); };
    document.head.appendChild(s);
  }
  // Reads a user-selected JSON file, POSTs it to the import endpoint, shows
  // a toast summarizing what was created/updated/warned about, then
  // refetches the full board dataset from scratch (rather than trying to
  // merge the import response) since an import can touch many
  // projects/tasks/links/markers at once.
  function handleImportFile(file) {
    var btn = document.getElementById('board-import-btn');
    var origText = btn.textContent;
    btn.textContent = 'Importing…';
    var reader = new FileReader();
    reader.onload = function () {
      var payload;
      try {
        payload = JSON.parse(reader.result);
      } catch (e) {
        showToast('That file is not valid JSON.');
        btn.textContent = origText;
        return;
      }
      apiRequest('POST', window.BOARD_IMPORT_URL, payload).then(function (summary) {
        var parts = [];
        if (summary.created.length) parts.push('Created: ' + summary.created.join(', '));
        if (summary.updated.length) parts.push('Updated: ' + summary.updated.join(', '));
        if (summary.warnings.length) parts.push(summary.warnings.length + ' warning(s): ' + summary.warnings.join(' '));
        showToast(parts.length ? parts.join(' — ') : 'Import complete.');
        btn.textContent = origText;
        return fetch(window.BOARD_DATA_URL).then(function (r) { return r.json(); });
      }).then(function (data) {
        if (!data) return;
        projects = data.projects;
        tasks = data.tasks;
        links = data.links;
        transitions = data.transitions || [];
        markers = data.markers || [];
        canEdit = data.can_edit;
        rebuildIndexes();
        computeRange();
        render();
      }).catch(function (err) {
        showToast('Import failed: ' + err.message);
        btn.textContent = origText;
      });
    };
    reader.onerror = function () {
      showToast('Could not read that file.');
      btn.textContent = origText;
    };
    reader.readAsText(file);
  }

  document.getElementById('board-import-btn').onclick = function () {
    document.getElementById('board-import-file').click();
  };
  document.getElementById('board-import-file').onchange = function (e) {
    var file = e.target.files[0];
    if (file) handleImportFile(file);
    e.target.value = '';
  };

  // html2canvas can't draw the stripes of unfunded money or the dots of leveraged
  // money (see board.css), so in its copy of the page they become pictures.
  function drawPatterns(doc) {
    Array.prototype.forEach.call(doc.querySelectorAll('.funding.unfunded, .funding.leveraged'), function (el) {
      var box = el.getBoundingClientRect(), small = !!el.closest('.funding-swatch');
      if (!box.width || !box.height) return;
      var canvas = document.createElement('canvas'), scale = 2;
      canvas.width = Math.ceil(box.width * scale); canvas.height = Math.ceil(box.height * scale);
      var ctx = canvas.getContext('2d');
      ctx.scale(scale, scale);
      ctx.fillStyle = doc.defaultView.getComputedStyle(el).getPropertyValue('--bar-color').trim() || '#647080'; // --ink-soft
      ctx.fillRect(0, 0, box.width, box.height);
      ctx.fillStyle = ctx.strokeStyle = '#fff';
      if (el.classList.contains('leveraged')) {
        var gap = small ? 4 : 8;
        for (var x = gap / 2; x < box.width + gap; x += gap) {
          for (var y = gap / 2; y < box.height + gap; y += gap) {
            ctx.beginPath(); ctx.arc(x, y, small ? 1.2 : 1.9, 0, 2 * Math.PI); ctx.fill();
          }
        }
      } else {
        var step = (small ? 4 : 8) * Math.SQRT2; // the stripes' spacing along the edge
        ctx.lineWidth = small ? 2 : 4;
        for (var at = -step; at < box.width + box.height + step; at += step) {
          ctx.beginPath(); ctx.moveTo(at - box.height - 4, -4); ctx.lineTo(at + 4, box.height + 4); ctx.stroke();
        }
      }
      el.style.background = 'url(' + canvas.toDataURL() + ') 0 0 / 100% 100% no-repeat';
    });
  }

  // Rasterizes the whole #board-app element to a PNG and triggers a browser
  // download, named after the current view (portfolio or project name).
  function takeSnapshot() {
    var snapBtn = document.getElementById('board-snapshot-btn');
    var origText = snapBtn.textContent;
    snapBtn.textContent = 'Rendering…';
    ensureHtml2Canvas(function () {
      var target = document.getElementById('board-app');
      setTimeout(function () { // brief delay so the "Rendering…" label paints before the (synchronous, blocking) capture starts
        html2canvas(target, { backgroundColor: '#F6F7F5', scale: 2, useCORS: true, onclone: drawPatterns }).then(function (canvas) {
          canvas.toBlob(function (blob) {
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            var scopeName = state.view === 'portfolio' ? 'portfolio' : (projectById[state.view] || {}).name || 'project';
            a.href = url;
            a.download = 'board-' + String(scopeName).toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-snapshot.png';
            document.body.appendChild(a); a.click(); document.body.removeChild(a);
            URL.revokeObjectURL(url);
            snapBtn.textContent = origText;
          });
        }).catch(function () {
          showToast('Snapshot failed. Try again, or use Export CSV for the underlying data.');
          snapBtn.textContent = origText;
        });
      }, 50);
    });
  }

  /* ============ init ============ */
  // Entry point: fetches the full board dataset once on page load, seeds
  // every module-level array, optionally jumps straight into a specific
  // project (BOARD_INITIAL_PROJECT_ID, set by board.html from the ?project=
  // query param so a deep link / browser refresh lands back where it was —
  // see history.replaceState in renderCrumbsAndAdd), then does the first render.
  // The view-only export has the dataset in the page instead.
  (viewOnly
    ? Promise.resolve(JSON.parse(document.getElementById('board-data').textContent))
    : fetch(window.BOARD_DATA_URL).then(function (r) { return r.json(); })
  ).then(function (data) {
    projects = data.projects;
    tasks = data.tasks;
    links = data.links;
    transitions = data.transitions || [];
    markers = data.markers || [];
    canEdit = data.can_edit;
    currentUserId = data.current_user_id;
    rebuildIndexes();
    if (window.BOARD_INITIAL_PROJECT_ID && projectById[window.BOARD_INITIAL_PROJECT_ID]) {
      state.view = window.BOARD_INITIAL_PROJECT_ID;
      state.expanded['p' + state.view] = true;
    }
    computeRange();
    render();
    new ResizeObserver(onPaneResize).observe(document.getElementById('board-timeline-scroll'));
  }).catch(function (err) {
    document.getElementById('board-label-inner').textContent = 'Failed to load board data: ' + err.message;
  });

})();
