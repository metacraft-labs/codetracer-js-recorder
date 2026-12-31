// The fixture page of tests/boundary/seeking.test.ts's range test across a
// caught exception (CodeTracer's JS-Boundary-Recording specification §12).
//
// As in seeking.js, each click on #go makes more than 256 boundary reads
// (Math.random), so a checkpoint comes at the start of the next task: every
// click is followed by one. On clicks THROW_CLICKS the handler calls a
// function that throws two frames below it and catches the exception. Each
// call the exception leaves reports its exit (`__ct.unwind`), so the
// checkpoints after those clicks, like every other, have no frame open.
//
// The page counts finished clicks in `data-finished` and sets
// `data-done="1"` after the last one, for the test to wait on.
(function () {
  var CLICKS = 6;
  var THROW_CLICKS = [2, 5];
  var clicks = 0;
  var finished = 0;

  function show(label, value) {
    document.getElementById("r-" + label).textContent = label + "=" + value;
  }

  function settle(parts) {
    if (--parts.left === 0) {
      finished++;
      document.body.setAttribute("data-finished", String(finished));
      if (finished === CLICKS) document.body.setAttribute("data-done", "1");
    }
  }

  function deepThrow(n) {
    throw new Error("click " + n);
  }

  function midPass(n) {
    deepThrow(n);
    return n;
  }

  function begin() {
    clicks += 1;
    var parts = { left: 2 };
    var sum = 0;
    for (var i = 0; i < 260; i++) sum += Math.random();
    show("sum", sum.toFixed(6));
    document.getElementById("count").textContent = String(clicks);
    setTimeout(function () {
      show("timeout", Date.now());
      settle(parts);
    }, 5);
    return parts;
  }

  function onGo() {
    var parts = begin();
    if (THROW_CLICKS.indexOf(clicks) >= 0) {
      try {
        midPass(clicks);
      } catch (e) {
        show("sum", e.message);
      }
    }
    fetch("/api/data?click=" + clicks)
      .then(function (r) {
        return r.json();
      })
      .then(function (j) {
        show("fetch", j.value + "/" + clicks);
        settle(parts);
      });
  }

  document.getElementById("go").addEventListener("click", onGo);
})();
