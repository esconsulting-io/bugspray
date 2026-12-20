import express from "express";

export function registerApiMiddleware(app: express.Express, jsonLimit: string) {
  app.use(express.json({ limit: jsonLimit }));
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
}
