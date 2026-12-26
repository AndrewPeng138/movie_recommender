variable "location" {
  description = "Azure region. The subscription's policy allows westus3, westus, canadacentral, belgiumcentral and northcentralus."
  type        = string
  default     = "westus3"
}

variable "github_repo" {
  description = "owner/name of the GitHub repository whose workflows may sign in to Azure."
  type        = string
  default     = "AndrewPeng138/movie_recommender"
}

variable "shared_resource_group" {
  description = "Resource group created by infra/bootstrap.sh, outside Terraform."
  type        = string
  default     = "rg-movierec-shared"
}

variable "shared_storage_account" {
  description = "Storage account created by infra/bootstrap.sh. Holds Terraform state and the eval corpus."
  type        = string
  default     = "stmovierecf082bd"
}

variable "initial_image" {
  description = "Image the container app is created with. Used only on first creation: after that the deploy job picks the image, and Terraform ignores it."
  type        = string
  default     = "ghcr.io/andrewpeng138/movie-recommender:8ac8b1e0ff982d93a27beb7508b37fb994b0ef09"
}
