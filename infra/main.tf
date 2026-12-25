# ---------------------------------------------------------------------------------------------------
# Azure resources for the backend.
#
# Everything here lives in one resource group, so the whole app can be removed with
# `terraform destroy`. The storage account for state and the eval corpus is deliberately outside it
# (see infra/bootstrap.sh).
#
# The container app itself is added on Day 3. This file holds what it will depend on.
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

# The shared host that container apps (and Stage 2's scheduled sync job) run in. Consumption-only:
# billed per second while running, nothing while scaled to zero.
resource "azurerm_container_app_environment" "app" {
  name                       = "cae-movierec"
  location                   = azurerm_resource_group.app.location
  resource_group_name        = azurerm_resource_group.app.name
  logs_destination           = "log-analytics"
  log_analytics_workspace_id = azurerm_log_analytics_workspace.app.id

  # Azure attaches this profile to every new environment on its own. Declared here so the code
  # matches what exists; without it, every plan proposes removing it.
  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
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

# Deploy job: only runs in the GitHub `production` environment, which only main can use. Its access to
# the container app is granted on Day 3, once the app exists.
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
  subject                   = "repo:${var.github_repo}:environment:production"
}
