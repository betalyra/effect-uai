declare module "virtual:starlight/components/EditLink" {
  const EditLink: typeof import("@astrojs/starlight/components/EditLink.astro").default
  export default EditLink
}

declare module "virtual:starlight/components/LastUpdated" {
  const LastUpdated: typeof import("@astrojs/starlight/components/LastUpdated.astro").default
  export default LastUpdated
}

declare module "virtual:starlight/components/Pagination" {
  const Pagination: typeof import("@astrojs/starlight/components/Pagination.astro").default
  export default Pagination
}

// Starlight's code component ships as source and imports these untyped.
declare module "virtual:astro-expressive-code/config"
declare module "virtual:astro-expressive-code/api"
declare module "virtual:astro-expressive-code/preprocess-config"
