declare const process: { readonly env: Readonly<Record<string, string | undefined>> };

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

export default function tailnetServers() {
  return {
    name: "t3-tailnet-servers",
    options(options: BuildOptions) {
      return {
        ...options,
        transform: {
          ...options.transform,
          define: {
            ...options.transform?.define,
            "process.env.EXPO_PUBLIC_T3_TAILNET_SERVERS": JSON.stringify(
              process.env.EXPO_PUBLIC_T3_TAILNET_SERVERS ?? "",
            ),
          },
        },
      };
    },
  };
}
