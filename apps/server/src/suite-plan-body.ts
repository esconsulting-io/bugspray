import express from "express";
import { SUITE_PLAN_MAX_BYTES } from "../../shared/suite-plan-bridge.js";
const parsePlan = express.json({ limit: SUITE_PLAN_MAX_BYTES, type: ["application/json", "application/*+json"] });
export const suitePlanJsonParser: express.RequestHandler = (req, res, next) => {
  parsePlan(req, res, error => {
    if (!error) return next();
    const status = (error as { status?: number }).status === 413 ? 413 : 400;
    res.status(status).json({ error: "Plan submission must be valid JSON within 512 KiB." });
  });
};
