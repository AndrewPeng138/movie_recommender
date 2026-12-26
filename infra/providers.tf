# ---------------------------------------------------------------------------------------------------
# Terraform and provider configuration.
#
# Terraform compares this code with its state (its record of what exists) and changes Azure to
# match: `terraform plan` shows the difference, `terraform apply` makes it.
# ---------------------------------------------------------------------------------------------------

terraform {
  required_version = ">= 1.9"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 5.16"
    }

    # Microsoft's plugin that sends requests straight to Azure's own interface. Used only where azurerm
    # cannot express a setting yet: see the Container Apps environment in main.tf.
    azapi = {
      source  = "Azure/azapi"
      version = "~> 2.14"
    }
  }

  # State lives in Azure Storage, not on the laptop. A local state file is lost with the laptop, and
  # the storage backend takes a lock during apply so two runs cannot change things at once.
  #
  # Created by infra/bootstrap.sh. Backend blocks cannot read variables, so the name is literal.
  # use_azuread_auth signs in as your Azure login: the account has shared keys switched off.
  backend "azurerm" {
    resource_group_name  = "rg-movierec-shared"
    storage_account_name = "stmovierecf082bd"
    container_name       = "tfstate"
    key                  = "movierec.tfstate"
    use_azuread_auth     = true
  }
}

provider "azurerm" {
  # The subscription comes from ARM_SUBSCRIPTION_ID (see docs/DEPLOY.md), and the precondition in
  # main.tf refuses to run against anything but Azure for Students.
  features {}

  # infra/bootstrap.sh registers the five providers this needs. Without this, the provider would try
  # to register a large default set on every run.
  resource_provider_registrations = "none"
}

# Signs in the same way as azurerm: your Azure CLI login, and ARM_SUBSCRIPTION_ID for the subscription.
provider "azapi" {}
