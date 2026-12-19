import { RouteLoading } from "@/components/route-loading";
import { ProductRouteSkeleton } from "@/components/route-skeletons";

const Loading = () => (
  <RouteLoading>
    <ProductRouteSkeleton />
  </RouteLoading>
);

export default Loading;
