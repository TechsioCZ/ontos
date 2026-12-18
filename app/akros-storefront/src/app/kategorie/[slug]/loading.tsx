import { RouteLoading } from "@/components/route-loading";
import { CategoryRouteSkeleton } from "@/components/route-skeletons";

const Loading = () => (
  <RouteLoading>
    <CategoryRouteSkeleton />
  </RouteLoading>
);

export default Loading;
