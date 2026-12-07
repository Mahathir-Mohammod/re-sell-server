import { Router } from "express";
import { cancelOrder, getDeliveryConfig, getMyOrders, getOrder, postDispute } from "../controllers/orderController.js";
import { validate } from "../middleware/validate.js";
import { verifyJWT } from "../middleware/verifyJWT.js";
import { checkUserStatus } from "../middleware/checkUserStatus.js";
import { myOrdersSchema, openDisputeSchema, orderIdSchema } from "../validators/orderValidator.js";

const router = Router();
const auth = [verifyJWT, checkUserStatus];

router.get("/my", auth, validate(myOrdersSchema), getMyOrders);
router.get("/config", getDeliveryConfig);
router.get("/:id", auth, validate(orderIdSchema), getOrder);
router.patch("/:id/cancel", auth, validate(orderIdSchema), cancelOrder);
router.post("/:id/dispute", auth, validate(orderIdSchema), validate(openDisputeSchema), postDispute);

export default router;