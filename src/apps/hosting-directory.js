// Shared with the website and Settings. Account and API details stay in hosting.js.
export const HOSTING_DIRECTORY = [
  {
    id: "vercel", name: "Vercel", category: "Hosting",
    description: "Projects, paused traffic and deployment status",
    reads: ["Project names, update times and whether traffic is paused", "Deployment status and timing for each project"],
  },
  {
    id: "netlify", name: "Netlify", category: "Hosting",
    description: "Sites, published deploys and deployment history",
    reads: ["Site names and when each site was last published", "Deploy status, creation times and publication dates"],
  },
  {
    id: "render", name: "Render", category: "Hosting",
    description: "Services, regions and deploy status",
    reads: ["Service names, types, regions and whether a service is suspended", "Deploy status and start and finish times"],
  },
  {
    id: "digitalocean", name: "DigitalOcean", category: "Hosting",
    description: "App Platform regions and deployment progress",
    reads: ["App names, regions and active deployments", "Deployment phases, step counts and times"],
  },
];
