# None of these are secrets. Client and tenant ids identify an identity; they grant nothing without a
# token, which is why they are stored as GitHub repository variables rather than secrets.

output "key_vault_name" {
  value = azurerm_key_vault.app.name
}

output "tenant_id" {
  value = data.azurerm_client_config.current.tenant_id
}

output "github_eval_client_id" {
  description = "GitHub variable AZURE_EVAL_CLIENT_ID."
  value       = azurerm_user_assigned_identity.github_eval.client_id
}

output "github_deploy_client_id" {
  description = "GitHub variable AZURE_DEPLOY_CLIENT_ID."
  value       = azurerm_user_assigned_identity.github_deploy.client_id
}

output "app_identity_id" {
  value = azurerm_user_assigned_identity.app.id
}

output "container_app_environment_id" {
  value = azurerm_container_app_environment.app.id
}
