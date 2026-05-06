import { Router, type IRouter } from "express";
import healthRouter from "./health";
import authRouter from "./auth";
import chorchaRouter from "./chorcha";
import libraryRouter from "./library";
import questionsRouter from "./questions";
import aiGenerateRouter from "./aiGenerate";
import adminRouter from "./admin";

const router: IRouter = Router();

router.use(healthRouter);
router.use(authRouter);
router.use("/chorcha", chorchaRouter);
router.use("/library", libraryRouter);
router.use("/library", questionsRouter);
router.use("/library", aiGenerateRouter);
router.use(adminRouter);

export default router;
