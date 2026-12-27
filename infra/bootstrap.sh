#!/usr/bin/env bash
# ---------------------------------------------------------------------------------------------------
# One-time setup for what Terraform cannot manage itself. Run once, before the first `terraform init`.
#
# Terraform keeps its state (its record of what it created) in a storage account. It cannot create
# the place it stores its own state, so that storage account is made here with the Azure CLI. The
# frozen evaluation corpus lives in the same account, because it must survive a `terraform destroy`
# of the app: re-uploading 978 MB after every teardown drill would be pointless.
#
# Safe to re-run: every command below is create-or-confirm.
#
# Usage:  bash infra/bootstrap.sh
# ---------------------------------------------------------------------------------------------------
set -euo pipefail

# Git Bash on Windows rewrites any argument that starts with "/" into a Windows path, which turns an
# Azure resource id ("/subscriptions/...") into "C:/Program Files/Git/subscriptions/...". No effect
# on Linux or macOS.
export MSYS_NO_PATHCONV=1

# Pinned by name. This account can also see a Colorado College subscription in the same directory;
# selecting by name means nothing here can land in it by accident.
SUBSCRIPTION_NAME="Azure for Students"

# The subscription's policy allows only five regions. West US 3 is the closest to Colorado and offers
# everything both stages need (Container Apps, Container Apps Jobs, Postgres, Key Vault).
LOCATION="westus3"

SHARED_RG="rg-movierec-shared"

SUBSCRIPTION_ID=$(az account list --query "[?name=='${SUBSCRIPTION_NAME}'].id" -o tsv)
if [ -z "$SUBSCRIPTION_ID" ]; then
    echo "No subscription named '${SUBSCRIPTION_NAME}'. Run 'az login' first." >&2
    exit 1
fi
az account set --subscription "$SUBSCRIPTION_ID"

# Storage account names are global across all of Azure, 3-24 lowercase letters and digits. A suffix
# derived from the subscription id is stable across re-runs and unlikely to collide with anyone else.
SUFFIX=$(printf '%s' "$SUBSCRIPTION_ID" | sha1sum | cut -c1-6)
STORAGE_ACCOUNT="stmovierec${SUFFIX}"

echo "Subscription:    ${SUBSCRIPTION_NAME}"
echo "Region:          ${LOCATION}"
echo "Storage account: ${STORAGE_ACCOUNT}"

# Resource providers are switched off by default on a new subscription. Registering is free. Done
# here, explicitly, rather than letting the Terraform provider register a large default set.
for provider in Microsoft.App Microsoft.OperationalInsights Microsoft.KeyVault Microsoft.Storage \
                Microsoft.ManagedIdentity; do
    az provider register --namespace "$provider" --wait
    echo "Registered ${provider}"
done

az group create --name "$SHARED_RG" --location "$LOCATION" --output none

# Shared-key access is disabled: every read and write must use an Azure AD identity (your login, or a
# CI identity with a role). An account key is a password that never expires, and nothing here needs
# one. Public blob access is off, so nothing in this account is ever reachable anonymously.
az storage account create \
    --name "$STORAGE_ACCOUNT" \
    --resource-group "$SHARED_RG" \
    --location "$LOCATION" \
    --sku Standard_LRS \
    --kind StorageV2 \
    --min-tls-version TLS1_2 \
    --allow-blob-public-access false \
    --allow-shared-key-access false \
    --output none

# Versioning and soft delete protect the state file. If a bad apply or a mistaken delete corrupts it,
# an earlier version can be restored instead of Terraform losing track of what it built.
az storage account blob-service-properties update \
    --account-name "$STORAGE_ACCOUNT" \
    --resource-group "$SHARED_RG" \
    --enable-versioning true \
    --enable-delete-retention true \
    --delete-retention-days 7 \
    --output none

# Created through the management API (container-rm), which your Owner role already covers. The
# data-plane equivalent would need the role assignment below, and those take minutes to propagate.
for container in tfstate corpus; do
    az storage container-rm create \
        --storage-account "$STORAGE_ACCOUNT" \
        --resource-group "$SHARED_RG" \
        --name "$container" \
        --public-access off \
        --output none
    echo "Container ready: ${container}"
done

# Owner manages the account but cannot read or write blobs: with shared keys off, data access needs
# its own role. This lets your login read and write Terraform state and upload the corpus.
ACCOUNT_ID=$(az storage account show --name "$STORAGE_ACCOUNT" --resource-group "$SHARED_RG" --query id -o tsv)
ME=$(az ad signed-in-user show --query id -o tsv)
az role assignment create \
    --assignee-object-id "$ME" \
    --assignee-principal-type User \
    --role "Storage Blob Data Contributor" \
    --scope "$ACCOUNT_ID" \
    --output none
echo "Granted your login blob read/write on ${STORAGE_ACCOUNT}"

echo
echo "Done. Role assignments can take a few minutes to apply before 'terraform init' works."
