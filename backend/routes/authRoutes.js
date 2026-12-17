import express from "express";
import { studentRegister, login, logout, getMe } from "../controllers/authController.js";
import { isAuthenticated } from "../middlewares/auth.js";
import { loginLimiter, registrationLimiter } from "../middlewares/rateLimiter.js";

const router = express.Router();

router.post("/student/register", registrationLimiter, studentRegister);
router.post("/login", loginLimiter, login);
router.post("/logout", isAuthenticated("Student", "Company", "TPO"), logout);
router.get("/me", isAuthenticated("Student", "Company", "TPO"), getMe);

export default router;
