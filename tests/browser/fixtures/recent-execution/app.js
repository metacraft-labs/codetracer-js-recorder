// The page's own code in tests/browser/recent-execution.test.ts: a site that
// does not record at the boundary, shipped instrumented (the test runs the
// instrumenter over this file and serves the result), whose `__ct` is the
// recent-execution ring. Lines are found by their text, never by number.
function warmUp(n) {
  var total = 0;
  for (var i = 0; i < n; i++) {
    total = total + i;
  }
  return total;
}

var warmed = warmUp(
  Number(new URLSearchParams(location.search).get("warm") || "3"),
);

function checkPassword(candidate) {
  if (candidate.length > 3) {
    throw new Error("login failed"); // THROW
  }
  return candidate;
}

function login() {
  var password = document.getElementById("pw").value; // READ-PASSWORD
  var header = "Bearer " + window.__token; // HEADER
  var attempt = { user: "visitor", secret: password }; // ATTEMPT
  checkPassword(password); // CHECK
}

document.getElementById("boom").addEventListener("click", login);
