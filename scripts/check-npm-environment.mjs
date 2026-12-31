#!/usr/bin/env node
/**
 * Fail unless the repository's `npm` environment guards the upload:
 *
 *   GH_TOKEN=... GITHUB_REPOSITORY=owner/name node scripts/check-npm-environment.mjs
 *
 * It must have required reviewers, or a pushed tag alone would publish, and it
 * must admit runs from `v*` tags only, or a run from any branch could ask for
 * the npm token. GITHUB_API_URL names another API than github.com's.
 */

const api = process.env.GITHUB_API_URL || "https://api.github.com";
const { GITHUB_REPOSITORY: repository, GH_TOKEN: token } = process.env;
if (!repository || !token) {
  console.error("GITHUB_REPOSITORY and GH_TOKEN must be set");
  process.exit(2);
}

async function get(what) {
  const response = await fetch(
    `${api}/repos/${repository}/environments/${what}`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
    },
  );
  if (!response.ok) throw new Error(`${what}: HTTP ${response.status}`);
  return response.json();
}

const problems = [];
try {
  const environment = await get("npm");
  const reviewers = (environment.protection_rules ?? [])
    .filter((rule) => rule.type === "required_reviewers")
    .flatMap((rule) => rule.reviewers ?? []);
  if (reviewers.length === 0) {
    problems.push(
      "it has no required reviewers: nobody would approve an upload",
    );
  }
  if (environment.deployment_branch_policy?.custom_branch_policies !== true) {
    problems.push(
      "it has no rule for tags: a run from any branch could use it",
    );
  } else {
    const { branch_policies: rules = [], total_count: total } = await get(
      "npm/deployment-branch-policies?per_page=100",
    );
    if (rules.length === 0) problems.push("it has no rule for tags");
    if (rules.length !== total) problems.push("not all of its rules were read");
    for (const rule of rules) {
      if (rule.type !== "tag" || !/^v/.test(rule.name)) {
        problems.push(
          `it admits the ${rule.type ?? "unknown"} ${JSON.stringify(rule.name)}, not only v* tags`,
        );
      }
    }
  }
} catch (error) {
  problems.push(`its rules cannot be read (${error.message})`);
}
for (const problem of problems) {
  console.error(`::error::the npm environment is not ready: ${problem}`);
}
if (problems.length > 0) process.exit(1);
console.log("the npm environment has reviewers and admits v* tags only");
