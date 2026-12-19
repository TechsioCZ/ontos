import { handleComgateNotification } from "@/ontos/comgate-notify";

export const dynamic = "force-dynamic";

export const POST = async (request: Request) => await handleComgateNotification(request);
