// Sensitive fields that must stay sensitive, recorded and replayed by
// tests/boundary/sensitive.test.ts:
//
// - `pw`, a password field the page declares public (`data-ct-public`,
//   ignored while it is a password field), whose `show` button toggles it
//   between `type=password` and `type=text`, as a "show password" control
//   does; `note`, a public field typed into between showing the password
//   and typing into it again; `source`, a sensitive text area a test
//   copies a secret from, to paste it into `pw`;
// - `exp`, a card's expiry picked from a `select` with
//   `autocomplete=cc-exp`;
// - number fields named `pin`, `otp`, `cvv` and `ssn`, which are no free
//   text, and `qty`, a number field whose name is no credential's, as the
//   control that number fields are otherwise recorded as typed.
//
// The page reads none of the values, so a replay with placeholders follows
// the recording exactly.
(function () {
  var $ = function (id) {
    return document.getElementById(id);
  };
  $("show").addEventListener("click", function () {
    var pw = $("pw");
    pw.type = pw.type === "password" ? "text" : "password";
  });
  $("finish").addEventListener("click", function () {
    document.body.setAttribute("data-done", "1");
  });
})();
