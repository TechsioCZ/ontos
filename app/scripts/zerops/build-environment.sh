# Sourced by build-app.sh (POSIX sh). A unit build reads the build variables of these families (unit identities hash
# them: buildEnvironment in delivery-plan.mts): MODERN_*, ULTRAMODERN_*, PUBLIC_*, RSPACK_*, RSBUILD_*, BROWSERSLIST*,
# ONTOS_*ORIGIN, NODE_ENV, NODE_OPTIONS and BABEL_ENV. Its environment is what the build declares, never what the
# container happens to carry: Zerops gives the build container its project variables (MODERN_PUBLIC_SITE_URL,
# ULTRAMODERN_MF_DEV_ORIGIN and others the runner does not have), and both would be baked into the bundles. So every
# variable of those families is unset unless the caller declares it here; build-app.sh then exports its own
# (ULTRAMODERN_PUBLIC_URL_*, ONTOS_CI_TYPECHECK_SEPARATE, NODE_OPTIONS). NODE_ENV stays unset: Rsbuild's build sets
# production. Runner and Zerops run this same file, so they compute the same identities and build the same output.
#
# Declared by the caller (zerops.yaml's app build.envVariables and the stage workflow's build job): the three public
# origins and the deployment environment. The release-identity overrides stay
# available as before; identities never hash them.
BUILD_DECLARED_VARIABLES='ONTOS_PUBLIC_ORIGIN ONTOS_STOREFRONT_ORIGIN ONTOS_SHOP_STOREFRONT_ORIGIN
ULTRAMODERN_DEPLOYMENT_ENVIRONMENT ULTRAMODERN_SOURCE_REVISION ULTRAMODERN_BUILD_MARKER'

# Runtime telemetry belongs to backend processes only.
unset ONTOS_MAPLE_ENDPOINT ONTOS_MAPLE_INGEST_KEY OTEL_DEPLOYMENT_ENVIRONMENT OTEL_SERVICE_VERSION

# Names only, one per line; a multi-line value cannot fake a name because each name is checked to be set.
for build_variable in $(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' | sort -u); do
  case "$build_variable" in
    MODERN_* | ULTRAMODERN_* | PUBLIC_* | RSPACK_* | RSBUILD_* | BROWSERSLIST* | ONTOS_*ORIGIN | NODE_ENV | NODE_OPTIONS | BABEL_ENV) ;;
    *) continue ;;
  esac
  case " $(printf '%s' "$BUILD_DECLARED_VARIABLES" | tr '\n' ' ') " in
    *" $build_variable "*) continue ;;
  esac
  build_variable_set=""
  eval "build_variable_set=\${$build_variable+set}"
  [ "$build_variable_set" = set ] || continue
  unset "$build_variable"
  echo "build environment: dropped undeclared $build_variable"
done
unset build_variable build_variable_set
