import express from "express";
import { CATALOG_VIDEO_ENVELOPE_BYTES } from "../../shared/catalog-videos.js";
const parseVideo = express.json({ limit: CATALOG_VIDEO_ENVELOPE_BYTES });
// Mount only on the authenticated inline-video POST, ahead of general metadata parsing.
export const catalogVideoJsonParser: express.RequestHandler = (req, res, next) => {
  parseVideo(req, res, error => {
    if ((error as { status?: number } | undefined)?.status === 413) {
      res.status(413).json({ error: "The video request must be at most 40 MiB.", code: "request_too_large" });
    } else next(error);
  });
};

const parsePart = express.raw({ type: "application/octet-stream", limit: 20 * 1024 * 1024 });
export const catalogVideoPartParser: express.RequestHandler = (req,res,next) => {
  parsePart(req,res,error => {
    if ((error as {status?:number}|undefined)?.status===413) res.status(413).json({error:"Each video part must be at most 20 MiB.",code:"part_too_large"});
    else next(error);
  });
};
