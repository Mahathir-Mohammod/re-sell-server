import { env } from "../config/env.js";
import { created, ok } from "../utils/apiResponse.js";
import {
  cancelOrderForBuyer,
  getOrderForBuyer,
  listMyOrders,
  openDispute,
} from "../services/orderService.js";

export async function getMyOrders(req, res) {
  const { items, meta } = await listMyOrders(req.user.id, req.validated.query);
  ok(res, items, meta);
}

export async function getOrder(req, res) {
  ok(res, await getOrderForBuyer(req.validated.params.id, req.user.id));
}

export async function cancelOrder(req, res) {
  ok(res, await cancelOrderForBuyer(req.validated.params.id, req.user.id));
}

export async function postDispute(req, res) {
  created(res, await openDispute(req.validated.params.id, req.user.id, req.validated.body));
}

// Small helper the success page needs: how much delivery costs right now.
export async function getDeliveryConfig(req, res) {
  ok(res, { deliveryFee: env.DELIVERY_FEE, currency: "usd" });
}