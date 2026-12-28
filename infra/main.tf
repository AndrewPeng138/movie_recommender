# ---------------------------------------------------------------------------------------------------
# Azure resources for the backend.
#
# Everything here lives in one resource group, so the whole app can be removed with
# `terraform destroy`. The storage account for state and the eval corpus is deliberately outside it
# (see infra/bootstrap.sh).
# ---------------------------------------------------------------------------------------------------

data "azurerm_client_config" "current" {}
data "azurerm_subscription" "current" {}

locals {
  # Key Vault names are global across Azure and limited to 24 characters. A suffix derived from the
  # subscription id keeps the name stable across teardown drills.
  suffix = substr(sha1(data.azurerm_subscription.current.subscription_id), 0, 6)

  # Scope for read access to the eval corpus. Built as a string rather than read through a data
  # source, because reading the storage account would copy its access keys into the state file.
  corpus_container_id = join("/", [
    "/subscriptions/${data.azurerm_subscription.current.subscription_id}",
    "resourceGroups/${var.shared_resource_group}",
    "providers/Microsoft.Storage/storageAccounts/${var.shared_storage_account}",
    "blobServices/default/containers/corpus",
  ])

  github_oidc_issuer = "https://token.actions.githubusercontent.com"
}

resource "azurerm_resource_group" "app" {
  name     = "rg-movierec"
  location = var.location

  lifecycle {
    # This login can also see a Colorado College subscription. Refuse to build anything unless
    # ARM_SUBSCRIPTION_ID points at the student subscription.
    precondition {
      condition     = data.azurerm_subscription.current.display_name == "Azure for Students"
      error_message = "Wrong subscription: set ARM_SUBSCRIPTION_ID to the Azure for Students subscription."
    }
  }
}

# --- Logging -----------------------------------------------------------------------------------------

# Container Apps sends console output here. Logs are billed per GB ingested, so the daily cap makes a
# runaway logging loop stop collecting rather than run up a bill. This app writes a few KB a day.
resource "azurerm_log_analytics_workspace" "app" {
  name                = "log-movierec"
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
  sku                 = "PerGB2018"
  retention_in_days   = 30
  daily_quota_gb      = 0.05
}

# --- Container Apps environment -----------------------------------------------------------------------

# The shared host that container apps (and Stage 2's scheduled sync job) run in. Consumption only:
# billed per second while running, nothing while scaled to zero.
#
# Written with azapi, not azurerm, for one setting. Azure now creates an environment in "Express" mode
# unless the request names a mode, and Express cannot read Key Vault secrets, run two revisions side
# by side, or run jobs. azurerm 5.16 cannot name a mode, so its environments come out Express (seen
# on 2026-12-25: the container app was refused with ExpressKeyVaultSecretsNotSupported).
# environmentMode first appears in the stable API in version 2026-07-01.
resource "azapi_resource" "environment" {
  type      = "Microsoft.App/managedEnvironments@2026-07-01"
  name      = "cae-movierec"
  parent_id = azurerm_resource_group.app.id
  location  = azurerm_resource_group.app.location

  body = {
    properties = {
      environmentMode = "WorkloadProfiles"
      workloadProfiles = [{
        name                = "Consumption"
        workloadProfileType = "Consumption"
      }]
      appLogsConfiguration = {
        destination = "log-analytics"
        logAnalyticsConfiguration = {
          customerId = azurerm_log_analytics_workspace.app.workspace_id
        }
      }
    }
  }

  # The workspace key is sent to Azure but never saved in the state file.
  sensitive_body = {
    properties = {
      appLogsConfiguration = {
        logAnalyticsConfiguration = {
          sharedKey = azurerm_log_analytics_workspace.app.primary_shared_key
        }
      }
    }
  }
}

# --- Secrets -----------------------------------------------------------------------------------------

# Holds the TMDB API key. The key itself is NOT a Terraform resource: anything Terraform creates is
# written to the state file in plain text. You set it from your own terminal (docs/DEPLOY.md), and
# the app reads it at runtime through its managed identity.
#
# RBAC mode: access is granted with ordinary Azure role assignments, the same model as everything
# else here, instead of the vault's older access-policy list.
resource "azurerm_key_vault" "app" {
  name                       = "kv-movierec-${local.suffix}"
  location                   = azurerm_resource_group.app.location
  resource_group_name        = azurerm_resource_group.app.name
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true

  # Short soft-delete window and no purge protection, so the teardown drill can reuse the name.
  soft_delete_retention_days = 7
  purge_protection_enabled   = false
}

# Being Owner of the subscription does not let you read or write secrets in an RBAC vault: data
# access is a separate permission. This lets your login set the TMDB key.
resource "azurerm_role_assignment" "me_secrets_officer" {
  scope                = azurerm_key_vault.app.id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = data.azurerm_client_config.current.object_id
}

# --- Identities --------------------------------------------------------------------------------------
#
# A managed identity is an Azure login with no password: Azure issues it short-lived tokens. Each one
# gets only the access it needs.

# The running app. It can read secrets from the vault and nothing else.
resource "azurerm_user_assigned_identity" "app" {
  name                = "id-movierec-app"
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
}

resource "azurerm_role_assignment" "app_secrets_user" {
  scope                = azurerm_key_vault.app.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.app.principal_id
}

# GitHub Actions signs in without any stored secret. GitHub issues each workflow run a signed token
# saying which repo, branch or environment it is running for. Azure trusts that token only when its
# "subject" matches one of the federated credentials below, and then hands back a short-lived Azure
# token for the matching identity.
#
# Two identities, not one, because a pull request must never be able to deploy. Permissions belong to
# the identity, so if PR runs and deploy runs shared one, a PR could get deploy rights.

# Evaluation gate: runs on pull requests and on pushes to main. Can only read the eval corpus.
resource "azurerm_user_assigned_identity" "github_eval" {
  name                = "id-movierec-gh-eval"
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
}

resource "azurerm_federated_identity_credential" "github_eval" {
  for_each = {
    pull-request = "repo:${var.github_repo}:pull_request"
    main         = "repo:${var.github_repo}:ref:refs/heads/main"
  }

  name                      = "github-${each.key}"
  user_assigned_identity_id = azurerm_user_assigned_identity.github_eval.id
  issuer                    = local.github_oidc_issuer
  audience                  = ["api://AzureADTokenExchange"]
  subject                   = each.value
}

resource "azurerm_role_assignment" "github_eval_corpus_reader" {
  scope                = local.corpus_container_id
  role_definition_name = "Storage Blob Data Reader"
  principal_id         = azurerm_user_assigned_identity.github_eval.principal_id
}

# Deploy job: only runs in the GitHub `azure-production` environment, which only main can use. It can
# change the container app and nothing else (see github_deploy_app below). Not `Production`: Vercel's
# GitHub integration already uses that name for its own releases, and sharing it would mix the two
# release histories.
resource "azurerm_user_assigned_identity" "github_deploy" {
  name                = "id-movierec-gh-deploy"
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
}

resource "azurerm_federated_identity_credential" "github_deploy" {
  name                      = "github-production"
  user_assigned_identity_id = azurerm_user_assigned_identity.github_deploy.id
  issuer                    = local.github_oidc_issuer
  audience                  = ["api://AzureADTokenExchange"]
  subject                   = "repo:${var.github_repo}:environment:azure-production"
}

# --- The backend -------------------------------------------------------------------------------------

resource "azurerm_container_app" "app" {
  name                         = "ca-movierec"
  resource_group_name          = azurerm_resource_group.app.name
  container_app_environment_id = azapi_resource.environment.id
  workload_profile_name        = "Consumption"

  # Multiple mode keeps the old version running beside a new one, so a deploy can test the new one
  # with no users on it and only then move traffic over. Single mode swaps straight away.
  revision_mode = "Multiple"

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.app.id]
  }

  # A reference to the vault, not the key itself: Container Apps fetches the value with the app's
  # identity, so it never passes through Terraform or its state file. The address is built by hand
  # because a data source lookup would copy the secret's value into state.
  secret {
    name                = "tmdb-api-key"
    key_vault_secret_id = "${azurerm_key_vault.app.vault_uri}secrets/tmdb-api-key"
    identity            = azurerm_user_assigned_identity.app.id
  }

  ingress {
    external_enabled = true
    target_port      = 3001

    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  template {
    # Scale to zero when idle, and never past one copy. One copy means one in-memory cache, the same as
    # Render today. Two would each start empty and split the cache hits.
    min_replicas = 0
    max_replicas = 1

    container {
      name   = "api"
      image  = var.initial_image
      cpu    = 0.25
      memory = "0.5Gi"

      env {
        name        = "TMDB_API_KEY"
        secret_name = "tmdb-api-key"
      }

      # No ALLOWED_ORIGINS, matching Render, which does not set it either. The browser never calls the
      # API from another site: Vercel forwards /api/* to the backend, so page and API share an address.

      # Liveness restarts a copy that stops answering. Readiness holds traffic back until a new copy
      # answers. /api/health never calls TMDB, so frequent checks cost nothing.
      liveness_probe {
        transport = "HTTP"
        port      = 3001
        path      = "/api/health"
      }

      # Azure's defaults (every 10 s, 3 passes in a row) held a woken copy back for about 32 s after
      # the app was already up in under 2 s, measured on five wake-ups. One pass every 2 s removes that.
      # Ten failures in a row (20 s) before traffic stops, so one busy moment can't cut off the only copy.
      readiness_probe {
        transport               = "HTTP"
        port                    = 3001
        path                    = "/api/health"
        interval_seconds        = 2
        success_count_threshold = 1
        failure_count_threshold = 10
      }
    }
  }

  lifecycle {
    # Terraform owns the app's shape; the deploy job owns which image runs and who gets traffic.
    # Without this, every `terraform apply` would roll the app back to initial_image.
    #
    # The version name is not listed because nobody sets one: Azure picks a fresh name for every change.
    # Terraform sends back whatever name the app remembers, so never pin one by hand (`--revision-suffix`).
    # The next change to the container would reuse it, and Azure refuses a reused name.
    ignore_changes = [
      template[0].container[0].image,
      ingress[0].traffic_weight,
    ]
  }

  # The app reads the key at startup, so its identity must already have vault access. This only matters
  # when everything is built from scratch, as in the teardown drill.
  depends_on = [azurerm_role_assignment.app_secrets_user]
}

# Contributor on this one app only: enough to create revisions and move traffic, nothing else in the
# subscription.
resource "azurerm_role_assignment" "github_deploy_app" {
  scope                = azurerm_container_app.app.id
  role_definition_name = "Contributor"
  principal_id         = azurerm_user_assigned_identity.github_deploy.principal_id
}
