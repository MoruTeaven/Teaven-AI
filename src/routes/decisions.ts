/**
 * 决策模型接口：
 * - POST /v1/decisions：OpenAI Decisions API 兼容（input + questions[] → answers[]）
 * - POST /v1/systemone：TypeSafe System One / Jev 兼容（state + questions{} → answers{}）
 */
import { invalidRequest } from "../http/errors";
import type { AuthContext, DecisionQuestion, DecisionRequest, Env, SystemOneQuestion, SystemOneRequest } from "../types";
import { readJsonObject, requireString } from "../utils/request";
import { runOpenAIPassthrough } from "./openai-passthrough";

function normalizeDecisionQuestions(value: unknown): DecisionQuestion[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalidRequest("questions must be a non-empty array", "questions");
  }
  if (value.length > 400) {
    throw invalidRequest("questions must contain at most 400 items", "questions");
  }
  return value.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw invalidRequest(`questions[${index}] must be an object`, "questions");
    }
    const question = raw as Record<string, unknown>;
    const type = question.type;
    if (type !== "predicate" && type !== "choice" && type !== "score") {
      throw invalidRequest(`questions[${index}].type must be predicate, choice or score`, "questions");
    }
    const instructions = question.instructions;
    if (typeof instructions !== "string" && !Array.isArray(instructions)) {
      throw invalidRequest(`questions[${index}].instructions must be a string or array`, "questions");
    }
    if (question.name !== undefined && typeof question.name !== "string") {
      throw invalidRequest(`questions[${index}].name must be a string`, "questions");
    }
    if (type === "choice") {
      const choices = question.choices;
      if (!Array.isArray(choices) || choices.length < 2 || choices.length > 255) {
        throw invalidRequest(`questions[${index}].choices must contain 2 to 255 items`, "questions");
      }
      const normalizedChoices = choices.map((choice, choiceIndex) => {
        if (typeof choice === "string" || typeof choice === "boolean") {
          return { value: choice };
        }
        if (!choice || typeof choice !== "object" || Array.isArray(choice)) {
          throw invalidRequest(`questions[${index}].choices[${choiceIndex}] must be an object`, "questions");
        }
        const item = choice as Record<string, unknown>;
        if (typeof item.value !== "string" && typeof item.value !== "boolean") {
          throw invalidRequest(`questions[${index}].choices[${choiceIndex}].value must be a string or boolean`, "questions");
        }
        return {
          value: item.value,
          ...(typeof item.description === "string" ? { description: item.description } : {})
        };
      });
      return {
        type: "choice",
        instructions,
        ...(typeof question.name === "string" ? { name: question.name } : {}),
        choices: normalizedChoices
      };
    }
    if (type === "score") {
      const levels = question.levels;
      if (!Array.isArray(levels) || levels.length === 0) {
        throw invalidRequest(`questions[${index}].levels must be a non-empty array`, "questions");
      }
      const normalizedLevels = levels.map((level, levelIndex) => {
        if (typeof level === "string") {
          return { label: level };
        }
        if (!level || typeof level !== "object" || Array.isArray(level)) {
          throw invalidRequest(`questions[${index}].levels[${levelIndex}] must be an object`, "questions");
        }
        const item = level as Record<string, unknown>;
        if (typeof item.label !== "string") {
          throw invalidRequest(`questions[${index}].levels[${levelIndex}].label must be a string`, "questions");
        }
        return {
          label: item.label,
          ...(typeof item.description === "string" ? { description: item.description } : {})
        };
      });
      return {
        type: "score",
        instructions,
        ...(typeof question.name === "string" ? { name: question.name } : {}),
        levels: normalizedLevels
      };
    }
    return {
      type: "predicate",
      instructions,
      ...(typeof question.name === "string" ? { name: question.name } : {})
    };
  });
}

function normalizeSystemOneQuestions(value: unknown): Record<string, SystemOneQuestion> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalidRequest("questions must be an object", "questions");
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) {
    throw invalidRequest("questions must not be empty", "questions");
  }
  const questions: Record<string, SystemOneQuestion> = {};
  for (const [name, raw] of entries) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw invalidRequest(`questions.${name} must be an object`, "questions");
    }
    const question = raw as Record<string, unknown>;
    const type = question.type;
    if (type === "noul") {
      if (question.criteria !== undefined && (!question.criteria || typeof question.criteria !== "object" || Array.isArray(question.criteria))) {
        throw invalidRequest(`questions.${name}.criteria must be an object`, "questions");
      }
      questions[name] = {
        type: "noul",
        ...(question.instructions !== undefined ? { instructions: question.instructions } : {}),
        ...(question.criteria !== undefined ? { criteria: question.criteria as { true?: unknown; false?: unknown } } : {})
      };
    } else if (type === "choice") {
      const criteria = question.criteria;
      if (!criteria || typeof criteria !== "object" || Array.isArray(criteria)) {
        throw invalidRequest(`questions.${name}.criteria must be an object`, "questions");
      }
      const optionCount = Object.keys(criteria).length;
      if (optionCount === 0 || optionCount > 255) {
        throw invalidRequest(`questions.${name}.criteria must contain 1 to 255 options`, "questions");
      }
      questions[name] = {
        type: "choice",
        ...(question.instructions !== undefined ? { instructions: question.instructions } : {}),
        criteria: criteria as Record<string, unknown>
      };
    } else if (type === "score") {
      const criteria = question.criteria;
      if (!Array.isArray(criteria) || criteria.length < 2 || criteria.length > 10) {
        throw invalidRequest(`questions.${name}.criteria must contain 2 to 10 levels`, "questions");
      }
      questions[name] = {
        type: "score",
        ...(question.instructions !== undefined ? { instructions: question.instructions } : {}),
        criteria
      };
    } else {
      throw invalidRequest(`questions.${name}.type must be noul, choice or score`, "questions");
    }
  }
  return questions;
}

export async function handleDecisions(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const body = await readJsonObject(request);
  const model = requireString(body.model, "model");
  if (body.input === undefined || body.input === null) {
    throw invalidRequest("input is required", "input");
  }
  if (typeof body.input !== "string" && typeof body.input !== "object") {
    throw invalidRequest("input must be a string, array or object", "input");
  }
  const questions = normalizeDecisionQuestions(body.questions);
  const requestBody: DecisionRequest = {
    ...body,
    model,
    input: body.input,
    questions
  };
  return runOpenAIPassthrough(request, env, auth, requestId, requestBody, {
    endpoint: "/v1/decisions",
    modality: "decision",
    capability: "decisions",
    buildRequest: (payload) => payload as DecisionRequest
  });
}

export async function handleSystemOne(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const body = await readJsonObject(request);
  const model = requireString(body.model, "model");
  if (body.state === undefined) {
    throw invalidRequest("state is required", "state");
  }
  const questions = normalizeSystemOneQuestions(body.questions);
  const requestBody: SystemOneRequest = {
    ...body,
    model,
    state: body.state,
    questions
  };
  return runOpenAIPassthrough(request, env, auth, requestId, requestBody, {
    endpoint: "/v1/systemone",
    modality: "decision",
    capability: "systemOne",
    buildRequest: (payload) => payload as SystemOneRequest
  });
}
