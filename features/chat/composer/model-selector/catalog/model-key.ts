import type { Model } from "@/shared/contracts/models"

export function modelItemKey(model: Pick<Model, "provider" | "model_id">): string {
  return `${model.provider}:${model.model_id}`
}
