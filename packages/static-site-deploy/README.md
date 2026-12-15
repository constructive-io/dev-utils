# Static site deploy

`@constructive-io/static-site-deploy` deploys an existing static export to a dedicated S3 bucket behind CloudFront. It does not provide hosting, build the site, or change a site's DNS.

## Local deploy

From a site repo with AWS CLI, curl, and the package installed:

```sh
pnpm exec static-site-deploy setup --site OWNER/REPO
pnpm build
pnpm exec static-site-deploy deploy --site OWNER/REPO --dir out
```

Setup uses your existing AWS CLI profile; it never asks for AWS credentials. When target settings are missing, it infers the HTTPS homepage from a domain-shaped repository name, looks up the CloudFront distribution for that host, and reads its S3 origin and bucket region. It prints the values found and prompts for anything it could not determine. A local deploy from an interactive terminal also asks for missing settings, saves the answers, and continues. The per-site appstash store contains only the bucket, distribution, homepage URL, region, and profile name. No `.env` file is needed.

Shell variables take precedence over saved values: `AWS_S3_BUCKET`, `AWS_CLOUDFRONT_DISTRIBUTION_ID`, `SITE_URL` (HTTPS), `AWS_REGION`, and `AWS_PROFILE`. Provisioning is optional and has a separate confirmation; automatic prompting during a deploy never provisions anything. To validate inputs without building or deploying, use `static-site-deploy check --site OWNER/REPO`.

Deploy lists the bucket and uploads only objects whose sizes or MD5 ETags do not match. It also repairs missing or outdated extensionless aliases. Objects with non-MD5 ETags (for example multipart uploads or SSE-KMS objects) are written again because equality cannot be established. Deploy waits for CloudFront invalidation and requires the public homepage to return HTTP 200 with HTML before pruning objects absent from the export and its aliases. If objects were deleted, it submits a final invalidation without waiting for it. Use a dedicated bucket and serialize deployments, including local ones.

By default, existing Markdown files (`*.md`) and the root `llms.txt` are preserved when absent from the export. Repeat `--preserve PATTERN` to replace that list with a site-specific list. Patterns match full keys, with `*` matching any number of characters, including slashes.

Per-site deploy options:

- `--dry-run` lists planned uploads, alias copies, and stale-key deletions. It needs read-only access to list the bucket, but does not upload, delete, invalidate CloudFront, check the homepage, or save answers to prompts.
- `--trailing-slash-aliases` adds `foo/` alongside `foo` for `foo/index.html`. The default creates only `foo`; neither mode creates an alias for the root `index.html`.
- `--verify-homepage` also requires the HTTP 200 HTML response body to match the export's `index.html` byte for byte before pruning. Use it when CloudFront serves the export without modifying the response body.
- `--cache-control 'GLOB=VALUE'` overrides caching for matching export keys. Repeat in priority order (first match wins). Aliases inherit the rule for their HTML source. Defaults: `_next/static/*` is public and immutable for one year; other HTML is public with `max-age=0, must-revalidate`; images are public for one day; everything else is public for five minutes.
- `--refresh-cache-control` forces writes even if the content is unchanged. Use it once to apply headers to existing objects when upgrading or changing cache rules. Preview the writes with `--dry-run`.

## CloudFront baseline

```sh
export SITE_URL=https://www.example.com/
pnpm exec static-site-deploy baseline --site OWNER/REPO --dry-run
pnpm exec static-site-deploy baseline --site OWNER/REPO
```

Use an AWS profile with CloudFront policy, function and distribution management permissions. The command changes the existing distribution, not DNS, certificates, or custom error responses; configure any 403/404 mapping to `/404.html` separately. Both the apex and www names must already be distribution aliases. The command refuses to replace another viewer-request function or to add the redirect alongside a Lambda@Edge viewer-request or viewer-response association. It attaches a distribution-specific response headers policy, replacing any currently attached response headers policy. Review those associations before applying. Dry-run reads CloudFront configuration without writing.

- The viewer-request Function issues a 301 from the apex to the HTTPS www host, keeping the request path and query parameters. Set `SITE_URL` to the HTTPS www homepage so the deployment health check does not hit the redirect.
- The policy sets HSTS (one day, no preload), nosniff, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, and disables camera, microphone and geolocation. After verifying the site, use `--hsts-seconds 31536000` to raise HSTS to one year.
- CSP is report-only by default. Supply `--csp 'POLICY'` to customize it (including a reporting endpoint if desired). Verify inline scripts, JSON-LD and embeds before adding `--enforce-csp`. Pass your chosen CSP and HSTS options on subsequent applications.
- `--next-static-cache` optionally adds or updates a `/_next/static/*` behavior, with CloudFront and browsers caching immutable assets for one year. Existing rules keep their priority; the command refuses to add a rule that would shadow another ordered behavior and fails if an earlier rule already fully shadows `/_next/static/*`. Once created, subsequent baseline runs keep it managed. Use it only for content-addressed exports.

## Static export checks in CI

```sh
pnpm exec static-site-deploy check out
```

Run after building the static export. The command uses local files only and exits nonzero if HTML pages are missing a nonempty `twitter:card` meta tag, links to internal pages or files are broken (including HTML fragment links; `key=value` fragments such as `/editor#source=...` are treated as client-side state), or sitemap pages receive no link from a different exported page. Relative and absolute links and clean HTML routes are supported. Pass `--trailing-slash-aliases` to the check if you also use it for deploy; it enables routes like `/guide/` for `guide/index.html`, not for `guide.html`. The default sitemap is `out/sitemap.xml`; `--sitemap PATH` selects a different path relative to the export. Local sitemap indexes are supported. Use `--site-url https://www.example.com/` or `SITE_URL` if the site URL cannot be inferred from the sitemap. External links are not fetched or checked. The existing `check --site OWNER/REPO` still validates deploy configuration.

## GitHub Actions and AWS OIDC

Run setup with AWS CLI v2 signed into the account that owns the bucket and distribution, `gh` signed in as a repository administrator, and `jq` and Bash installed. Discovery uses the selected profile to read the account ID from STS and needs permission to list CloudFront distributions and read the S3 bucket location. Provisioning also needs IAM permissions to manage the GitHub OIDC provider, the dedicated role, and its inline policy.

```sh
export AWS_PROFILE=example-profile
pnpm exec static-site-deploy setup --site acme/site.example --provision --role-name example-site-deploy --dry-run
```

Replace the placeholders. For a GitHub repository whose name is not a domain, provide `SITE_URL` so discovery can match the correct alias. Explicit targets and `--account-id` (or `AWS_ACCOUNT_ID`) override discovery. `--reviewer` is optional; leave it unset to keep existing reviewer settings. `--dry-run` can read from AWS to discover settings but does not change AWS, GitHub, or stored values. Remove it to apply; use `--provision --yes` for unattended provisioning when all settings are supplied or discoverable. Use a separate role for each site. Sites in the same AWS account reuse the GitHub OIDC provider, not the role or credentials. Do not share or store AWS access keys in GitHub or in appstash.

Provisioning creates or reuses the IAM provider, sets an exact AWS audience and subject for the repository's `production` environment and `refs/heads/main` (or `--branch`), and restricts permissions to the selected S3 bucket and CloudFront distribution. It sets the GitHub repository-wide OIDC template to `["repo","context","ref"]`; check for other OIDC integrations before applying. Repositories that use immutable OIDC subjects keep them, and the role trusts the subject GitHub reports, such as `repo:OWNER@OWNER-ID/REPO@REPO-ID:environment:production:ref:refs/heads/main`. It sets `production` environment variables for the deployment targets, region, homepage, and role ARN. It never dispatches a deployment.

If GitHub rejects the reviewer because the billing plan does not support required reviewers, setup retries without setting a reviewer. Setup warns if the `production` environment has no required reviewer and still restricts it to the configured branch. Setup requests that GitHub disable administrator bypass and stops before changing IAM trust if GitHub does not confirm it is disabled. If the environment is deleted, revoke AWS role trust until the environment and its protections are restored.

Use `workflow_dispatch` to start manually. Build in an unprivileged job, then use a separate `production` job with `contents: read` and `id-token: write` and the build artifact. In that job, configure AWS OIDC credentials with `aws-actions/configure-aws-credentials` using `vars.AWS_DEPLOY_ROLE_ARN` and `vars.AWS_REGION`. Pass `AWS_S3_BUCKET`, `AWS_CLOUDFRONT_DISTRIBUTION_ID`, `SITE_URL`, and `AWS_REGION` from `vars` to `static-site-deploy deploy`. On GitHub Actions, the repo is inferred from `GITHUB_REPOSITORY`. CI never reads the local store or prompts; missing or invalid configuration fails before uploads.
