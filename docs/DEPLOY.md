# Deploying the backend to Azure

How the Azure copy of the backend is built, released, rolled back, torn down and rebuilt. Every
timing here was measured on the dates given; none are estimates.

Render still runs its own copy from `main` as a standby. Vercel decides which copy users reach
(`vercel.json`), so switching between them is a one-line change there.

## What exists

| Where | What | Managed by |
|---|---|---|
| `rg-movierec-shared` | Storage account `stmovierecf082bd`: Terraform state (`tfstate`) and the frozen eval corpus (`corpus`) | `infra/bootstrap.sh`, run once |
| `rg-movierec` | Log Analytics, the Container Apps environment, Key Vault, three managed identities, the container app | Terraform (`infra/`) |
| Subscription | Budget `movierec-monthly`: $10 a month, emails at 50%, 90% and 100% | Set by hand in the portal |
| GitHub | Environment `azure-production` (only `main` may use it) and repository variables | Set by hand, see below |
| GHCR | `ghcr.io/andrewpeng138/movie-recommender`, public, one tag per commit | The deploy job |

Everything is in the **Azure for Students** subscription, region `westus3`. The Terraform code
refuses to run against any other subscription.

## One-time setup

1. `az login`, then `bash infra/bootstrap.sh`. It registers the resource providers and creates the
   shared storage account. Safe to re-run.
2. Upload the frozen corpus to the `corpus` container as `corpus.tar.gz`, with the command in step 7
   of `docs/CORPUS.md`. Its SHA-256 must match `eval/corpus.sha256`.
3. Build the app from code, in two steps (the next section).
4. In the GHCR package settings, under **Manage Actions access**, give this repository **Write**.
   Without it the deploy job cannot push images.
5. Create the GitHub environment `azure-production` with a deployment branch policy that allows only
   `main`.
6. Set these repository variables (Settings → Secrets and variables → Actions → Variables). None of
   them is secret: they name identities, and grant nothing without GitHub's signed token.

   | Variable | Value |
   |---|---|
   | `AZURE_TENANT_ID` | `terraform output -raw tenant_id` |
   | `AZURE_SUBSCRIPTION_ID` | the Azure for Students subscription id |
   | `AZURE_EVAL_CLIENT_ID` | `terraform output -raw github_eval_client_id` |
   | `AZURE_DEPLOY_CLIENT_ID` | `terraform output -raw github_deploy_client_id` |

## Building from code

The app reads the TMDB key from Key Vault when it starts, so the key has to be in the vault before
the app exists. That is why the build has two steps with a manual one between them. The key is never
a Terraform resource: Terraform writes everything it manages into its state file in plain text.

```bash
cd infra
terraform init

# Step 1: the resource group, the vault, and your permission to write secrets into it.
terraform apply -target=azurerm_role_assignment.me_secrets_officer
```

Then put the key in the vault from your own terminal, so it never appears on screen, in shell
history, or in this repository. In PowerShell:

```powershell
$k = Read-Host "TMDB key" -AsSecureString; az keyvault secret set --vault-name kv-movierec-f082bd --name tmdb-api-key --value ([System.Net.NetworkCredential]::new('', $k).Password) --query id -o tsv; Remove-Variable k
```

In Git Bash:

```bash
read -rs -p "TMDB key: " TMDB_API_KEY && echo && az keyvault secret set --vault-name kv-movierec-f082bd --name tmdb-api-key --value "$TMDB_API_KEY" --query id -o tsv; unset TMDB_API_KEY
```

A `Forbidden` error means the role from step 1 has not spread through Azure yet. Wait a minute and
run it again.

```bash
# Step 2: everything else.
terraform apply
```

The app starts on `var.initial_image`. The next release replaces it.

**Check it:** `terraform output -raw app_url`, then
`node scripts/smoke-check.js <that url> <the initial image's commit>`, and `terraform plan` must
report no changes.

## Releasing

A merge into `main` releases automatically once all four checks pass: Lint and boot check, Evaluation
gate, Docker check, Terraform check. The **Deploy to Azure** job in `.github/workflows/ci.yml`:

1. builds the image with the commit baked in and pushes `:<full sha>` to GHCR
2. signs in to Azure as `id-movierec-gh-deploy`, which only a job in `azure-production` can do
3. pins traffic to the revision serving now, by name
4. creates a revision at 0% traffic, numbered by Azure (for example `ca-movierec--0000003`), and
   checks that it runs this commit's image
5. runs `scripts/smoke-check.js` against that revision's own address
6. moves 100% of traffic to it, then runs the smoke test against the public address

If any step after 3 fails, the job puts traffic back on the previous revision and deactivates the
new one. To re-release `main` by hand, run the workflow from the Actions tab (**Run workflow**).

Measured on 2026-12-27: the deploy job takes 147 s, 65 s of which is the new revision waking from
zero. The whole run, with the four checks first, takes about 3.5 minutes.

## Rolling back

The previous revision keeps running with no traffic. Every successful release writes the exact
command into its run summary. It has this shape:

```bash
az containerapp ingress traffic set -n ca-movierec -g rg-movierec --revision-weight <previous revision>=100
```

Measured on 2026-12-27: 19 s until the old revision answered on the public address.

Revision names are numbers Azure counts up, so look up which commit each one runs by its image tag:

```bash
az containerapp revision list -n ca-movierec -g rg-movierec \
  --query "[].{name:name, image:properties.template.containers[0].image, traffic:properties.trafficWeight, active:properties.active}" -o table
```

**Why Azure picks the names.** The release job once named each revision after its commit. Azure
remembers the last name used, and `terraform apply` sends it back with any change to the container,
such as a new environment variable. Azure refuses a reused name, so every such apply failed. Without
a pinned name, Azure picks a fresh one each time. A revision made by `terraform apply` starts with no
traffic and reaches visitors at the next release, which copies the latest settings.

Don't run `terraform apply` while a release is running. Both create revisions. The release checks
that the newest one runs its own image, so it may fail and roll back. Or Terraform, having read the
app before the release, may send the older image back in a revision of its own. That revision gets
no visitors, but the next release copies its settings. Run `terraform plan` again after a release.

Re-running a failed release of the same commit is safe. Azure already has that image, so it creates
nothing new. The release switches the version from the failed run back on and tests it again.

## Tearing down and rebuilding

```bash
cd infra && terraform destroy
```

This removes everything in `rg-movierec`. The shared storage account, the budget, the GHCR images and
the GitHub settings are untouched. The azurerm provider purges the deleted vault by default, so its
name can be reused at once.

To rebuild, follow **Building from code**, then update `AZURE_EVAL_CLIENT_ID` and
`AZURE_DEPLOY_CLIENT_ID`: the identities are new, so their client ids change.

**The app's address changes too.** Azure gives each new environment a random domain (for example
`bravestone-579e042f` became `gentleplant-fe9b34d7`). Anything pointing at the Azure address,
`vercel.json` after the cutover included, must be updated after a rebuild.

Drill on 2026-12-27:

| Step | Time |
|---|---|
| `terraform destroy` (15 resources) | 26 min 40 s, 24 min of it deleting the Container Apps environment |
| Step 1 apply (3 resources) | 3 min 53 s |
| Setting the key by hand | a few minutes, interactive |
| Step 2 apply (12 resources) | 4 min 5 s |
| Smoke test of the rebuilt app | passed; 16 s to wake, 30 tfidf results |

## Costs

Actual cost from Cost Management for 2026-12-20 to 2026-12-27, everything included: **$0.024**.

| Service | Cost |
|---|---|
| Bandwidth (CI downloading the 201 MB corpus) | $0.0235 |
| Key Vault | $0.0004 |
| Storage | $0.0001 |
| Log Analytics | $0.0000 |
| Container Apps | no charge recorded (inside the monthly free allowance) |

Cost data lags by up to a day. The Azure for Students credit is $100 and expires 2027-12-25. The
cost and usage interface (`az consumption usage list`) returns no amounts for this kind of
subscription; query Cost Management instead.

## Things that will bite you

- **Azure now creates Container Apps environments in "Express" mode** unless the request names a
  mode. Express cannot read Key Vault secrets, run two revisions side by side, or run jobs. azurerm
  5.16 cannot name a mode, so the environment is an `azapi_resource` with
  `environmentMode = "WorkloadProfiles"`. Do not convert it back to `azurerm_container_app_environment`.
- **Required checks are matched by name.** Renaming a job in `ci.yml` leaves the old name required in
  the `main protection` ruleset, and every PR waits forever for a check that never reports.
- **The corpus expires on 2027-06-01**, five months after it was fetched, because TMDB's terms
  forbid keeping their data for more than six. After that the evaluation gate fails on its TMDB
  request count instead of quietly refetching. Refreshing the corpus means a new baseline and a new
  archive upload (`docs/CORPUS.md`).
- **Container Apps' filesystem is ephemeral**, like Render's. The in-memory cache starts empty on
  every new replica.
- **A scaled-to-zero revision takes about 15 to 65 s to answer.** The smoke test allows 4 minutes.
  Measured on 2026-12-29 with Azure's own event times:
  - Before the readiness check was tuned (Azure's default, every 10 s with 3 passes), every wake
    waited 32 to 37 s after the app was already up. Five wakes took 47 to 80 s. Checking every
    2 s with 1 pass cut that wait to 1 to 4 s; ten wakes then took 16 to 64 s.
  - What remains is Azure's own startup. In 7 of 15 wakes across three apps, Azure took 25 to
    40 s longer before starting the container. It is not the Key Vault key or the image: a test
    app with Microsoft's sample image and no key had the same slow wakes (2 of 5). No setting
    removes it; keeping one copy always running would, at an estimated $4.30 a month.
