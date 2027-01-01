import { checkComgatePayment } from "@/ontos/comgate-start";

export const dynamic = "force-dynamic";

export const POST = async (request: Request) => await checkComgatePayment(request);
