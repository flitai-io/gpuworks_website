# GPUWorks release website

Static release website for `https://gpuworks.zstack.ai`.

- `public/`: HTML, CSS, JavaScript, product screenshots, release files and generated JSON.
- `deploy/refresh-data.sh`: reads the last 20 master pipelines and their jobs from GitLab, then mirrors and merges the newest pipeline whose release jobs all succeeded: the four per-archive jobs `release-build-{linux,macos}-{amd64,arm64}` (gpuworks MR !410), or `release-build` and `release-build-macos` in pipelines from before them; it also mirrors the newest successful `docs-build` artifact into `public/docs/`.
- `deploy/refresh-releases.sh` (run at the end of `refresh-data.sh`): lists `vYY.M.PATCH` tags and `release/YY.M` branches from GitLab, mirrors the newest tag of every release line from the public distribution source (Aliyun OSS `releases/<tag>/`, kept forever) into `public/downloads/<tag>/` after checking every archive against that tag's `SHA256SUMS`, and writes `public/data/releases.json`. A release branch with no tag yet is listed without packages.
- `deploy/refresh-ee.sh` (run by `refresh-data.sh` before `refresh-releases.sh`; a failure there is logged and skipped): reads the last 20 master pipelines of the gpuworks-ee project (`zstackio/gpuworks-ee`, override with `GITLAB_EE_PROJECT_PATH`), takes the newest one whose `ee-package-upgrade-linux-{amd64,arm64}` jobs succeeded (plus its `ee-package-cluster-linux-amd64` job when that succeeded), checks every archive against its job's checksums, and renames a verified stage into `public/downloads/ee/<release>/` with a merged `SHA256SUMS`; it keeps the newest 3 release directories (`EE_KEEP`) and writes `public/data/ee.json` for the "企业版" section. The site's GitLab token needs read access to that project.
- `deploy/Caddyfile`: dedicated Caddy site block.
- `deploy/gpuworks-site-refresh.*`: five-minute systemd refresh timer.

## Artifacts web app (`gpuworks.zstack.ai/artifacts`)

`artifacts-app/` replaces the legacy hourly Hugo static build with a single Go
binary (`bin/artifacts-server`, embedded React + TypeScript SPA) running on
`mirror1` behind Caddy (`/artifacts` and `/artifacts/*` → `127.0.0.1:8791`).

- **Git sync & index**: maintains a local checkout of `wei.wang/gpuworks-artifacts`
  under `artifacts-work/repo`, fetches incrementally every 90s (plus on-demand
  via the topbar sync button), indexes real git last-modified timestamps/commits,
  and serves instant filename + full-text Markdown search.
- **Reader & raw files**: `/artifacts/raw/<path>` serves verbatim repository
  files with true MIME types so Markdown relative images and self-contained HTML
  reports render cleanly; the SPA sidebar stays mounted and never collapses when
  switching between Markdown, HTML, images, or directories.
- **Online Markdown editor & GitLab MR**: authenticated via GitLab OAuth2
  (`config/artifacts.env`, scope `api`), supports editing/creating `.md` files
  with live split preview, line-level diff, and pasting/dragging images either
  into the MR (`images/...`) or to external image hosts (`freeimage.host` /
  `picui.cn`). All edits create a feature branch and open a GitLab Merge Request
  (direct pushes to `master` are disabled).

Build and deploy:

```sh
./deploy/deploy-artifacts-app.sh
```

Secrets live in `/home/zstack/gpuworks-site/config/gitlab.env` and
`/home/zstack/gpuworks-site/config/artifacts.env` (both mode `0600`, gitignored).
The legacy `artifacts-site/` and `deploy/refresh-artifacts.py` remain in git
for reference while `gpuworks-artifacts.service` replaces
`gpuworks-site-artifacts.timer`.


The GitLab token is never stored in the repository or public directory. The deployed service reads it from `/home/zstack/gpuworks-site/config/gitlab.env` with mode `0600`.

`SITE_ROOT` is fixed by the systemd service to `/home/zstack/gpuworks-site/public`; only `GITLAB_URL` and `GITLAB_TOKEN` belong in the private environment file.

Pass-rate semantics are deliberately narrow: `success / (success + failed)`. Running, queued, canceled, skipped and manual jobs are excluded. Fixed gpu3, Ascend and PPU acceptance is not represented as continuous CI because those machines are not registered as dedicated CI jobs.
