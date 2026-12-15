import type { OrderPatch } from "./db";

export function parseOrderPatchBody(
  body: Record<string, unknown>,
): { patch: OrderPatch } | { error: string } {
  const patch: OrderPatch = {};

  if (body.background !== undefined) {
    if (typeof body.background !== "string") {
      return { error: "背景需要是文本" };
    }
    patch.background = body.background;
  }
  if (body.description !== undefined) {
    if (typeof body.description !== "string") {
      return { error: "描述需要是文本" };
    }
    patch.description = body.description;
  }
  if (body.improvement !== undefined) {
    if (typeof body.improvement !== "string") {
      return { error: "改进需要是文本" };
    }
    patch.improvement = body.improvement;
  }
  if (body.tradeStyle !== undefined) {
    if (body.tradeStyle !== "scalp" && body.tradeStyle !== "swing") {
      return { error: "类型必须是 scalp 或 swing" };
    }
    patch.tradeStyle = body.tradeStyle;
  }
  if (body.trendAlignment !== undefined) {
    if (
      body.trendAlignment !== null &&
      body.trendAlignment !== "with_trend" &&
      body.trendAlignment !== "counter_trend"
    ) {
      return { error: "顺/逆势必须是 with_trend、counter_trend 或 null" };
    }
    patch.trendAlignment = body.trendAlignment;
  }
  if (body.reviewed !== undefined) {
    if (typeof body.reviewed !== "boolean") {
      return { error: "归档状态需要是布尔值" };
    }
    patch.reviewed = body.reviewed;
  }
  if (body.reviewGrade !== undefined) {
    if (
      body.reviewGrade !== null &&
      body.reviewGrade !== "a_plus" &&
      body.reviewGrade !== "red_flag" &&
      body.reviewGrade !== "skip_be" &&
      body.reviewGrade !== "skip"
    ) {
      return { error: "复盘评级必须是 a_plus、red_flag、skip_be、skip 或 null" };
    }
    patch.reviewGrade = body.reviewGrade;
  }
  if (body.screenshots !== undefined) {
    if (!Array.isArray(body.screenshots) || body.screenshots.some((s) => typeof s !== "string")) {
      return { error: "截图列表格式不正确" };
    }
    patch.screenshots = [...new Set(body.screenshots.map((s) => s.trim()).filter(Boolean))];
  }
  if (body.customFields !== undefined) {
    if (!body.customFields || typeof body.customFields !== "object" || Array.isArray(body.customFields)) {
      return { error: "自定义字段格式不正确" };
    }
    const cleaned: Record<string, string[]> = {};
    for (const [key, val] of Object.entries(body.customFields)) {
      if (!Array.isArray(val) || val.some((v) => typeof v !== "string")) {
        return { error: "自定义字段格式不正确" };
      }
      const items = [...new Set(val.map((v) => v.trim()).filter(Boolean))];
      if (items.length > 0) cleaned[key] = items;
    }
    patch.customFields = cleaned;
  }

  if (
    patch.background === undefined &&
    patch.description === undefined &&
    patch.improvement === undefined &&
    patch.tradeStyle === undefined &&
    patch.trendAlignment === undefined &&
    patch.reviewed === undefined &&
    patch.reviewGrade === undefined &&
    patch.screenshots === undefined &&
    patch.customFields === undefined
  ) {
    return { error: "没有提供需要更新的字段" };
  }

  return { patch };
}
