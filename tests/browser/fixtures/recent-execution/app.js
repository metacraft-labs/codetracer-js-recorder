// The page's own code in tests/browser/recent-execution.test.ts: a site that
// does not record at the boundary, shipped instrumented (the test runs the
// instrumenter over this file and serves the result), whose `__ct` is the
// recent-execution ring. Lines are found by their text, never by number.
var params = new URLSearchParams(location.search);

function warmUp(n) {
  var total = 0;
  for (var i = 0; i < n; i++) {
    total = total + i;
  }
  return total;
}

var warmed = warmUp(Number(params.get("warm") || "3"));

// A strength meter: it reads the field on every keystroke, so the ring
// records each prefix of what is typed.
function meter() {
  var typed = document.getElementById("pw").value; // METER
  return typed.length;
}

if (params.get("meter")) {
  document.getElementById("pw").addEventListener("input", meter);
}

function checkPassword(candidate) {
  if (candidate.length > 3) {
    throw new Error("login failed"); // THROW
  }
  return candidate;
}

function login() {
  var password = document.getElementById("pw").value; // READ-PASSWORD
  var lower = password.toLowerCase(); // LOWER
  var header = "Bearer " + window.__token; // HEADER
  var attempt = { user: "visitor", secret: password }; // ATTEMPT
  if (params.get("clear")) {
    // The field no longer holds what the page read from it.
    document.getElementById("pw").value = ""; // CLEAR
  }
  checkPassword(password); // CHECK
}

// A page that keeps what was typed as it is typed, and uses it later (after
// clearing the field).
var saved = "";
function keep() {
  saved = document.getElementById("pw").value; // KEEP
}

function loginSaved() {
  var kept = saved; // KEPT-READ
  var attempt = { user: "visitor", secret: kept }; // KEPT-ATTEMPT
  document.getElementById("pw").value = ""; // KEPT-CLEAR
  checkPassword(kept); // KEPT-CHECK
}

if (params.get("save")) {
  document.getElementById("pw").addEventListener("input", keep);
  document.getElementById("boom").addEventListener("click", loginSaved);
} else {
  document.getElementById("boom").addEventListener("click", login);
}
