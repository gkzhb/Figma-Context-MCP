import { FastMCP } from "fastmcp";
import { z } from "zod";
import type { GetFileResponse, GetFileNodesResponse } from "@figma/rest-api-spec";
import { FigmaService, type FigmaAuthOptions } from "./services/figma.js";
import {
  simplifyRawFigmaObject,
  allExtractors,
  collapseSvgContainers,
} from "./extractors/index.js";
import yaml from "js-yaml";
import { Logger, writeLogs } from "./utils/logger.js";
import { getServerConfig } from "./config.js";

// Define schemas using zod
const getFigmaDataParams = {
  fileKey: z
    .string()
    .regex(/^[a-zA-Z0-9]+$/, "File key must be alphanumeric")
    .describe(
      "The key of the Figma file to fetch, often found in a provided URL like figma.com/(file|design)/<fileKey>/...",
    ),
  nodeId: z
    .string()
    .regex(
      /^I?\d+[:|-]\d+(?:;\d+[:|-]\d+)*$/,
      "Node ID must be like '1234:5678' or 'I5666:180910;1:10515;1:10336'",
    )
    .optional()
    .describe(
      "The ID of the node to fetch, often found as URL parameter node-id=<nodeId>, always use if provided. Use format '1234:5678' or 'I5666:180910;1:10515;1:10336' for multiple nodes.",
    ),
  depth: z
    .number()
    .optional()
    .describe(
      "OPTIONAL. Do NOT use unless explicitly requested by the user. Controls how many levels deep to traverse the node tree.",
    ),
};

const downloadFigmaImagesParams = {
  fileKey: z
    .string()
    .regex(/^[a-zA-Z0-9]+$/, "File key must be alphanumeric")
    .describe("The key of the Figma file containing the images"),
  nodes: z
    .object({
      nodeId: z
        .string()
        .regex(
          /^I?\d+[:|-]\d+(?:;\d+[:|-]\d+)*$/,
          "Node ID must be like '1234:5678' or 'I5666:180910;1:10515;1:10336'",
        )
        .describe("The ID of the Figma image node to fetch, formatted as 1234:5678"),
      imageRef: z
        .string()
        .optional()
        .describe(
          "If a node has an imageRef fill, you must include this variable. Leave blank when downloading Vector SVG images.",
        ),
      fileName: z
        .string()
        .regex(
          /^[a-zA-Z0-9_.-]+\.(png|svg)$/,
          "File names must contain only letters, numbers, underscores, dots, or hyphens, and end with .png or .svg.",
        )
        .describe(
          "The local name for saving the fetched file, including extension. Either png or svg.",
        ),
      needsCropping: z
        .boolean()
        .optional()
        .describe("Whether this image needs cropping based on its transform matrix"),
      cropTransform: z
        .array(z.array(z.number()))
        .optional()
        .describe("Figma transform matrix for image cropping"),
      requiresImageDimensions: z
        .boolean()
        .optional()
        .describe("Whether this image requires dimension information for CSS variables"),
      filenameSuffix: z
        .string()
        .optional()
        .describe(
          "Suffix to add to filename for unique cropped images, provided in the Figma data (e.g., 'abc123')",
        ),
    })
    .array()
    .describe("The nodes to fetch as images"),
  pngScale: z
    .number()
    .positive()
    .optional()
    .default(2)
    .describe(
      "Export scale for PNG images. Optional, defaults to 2 if not specified. Affects PNG images only.",
    ),
  localPath: z
    .string()
    .describe(
      "The absolute path to the directory where images are stored in the project. If the directory does not exist, it will be created. The format of this path should respect the directory format of the operating system you are running on. Don't use any special character escaping in the path name either.",
    ),
};

// Type definition for createFastMCPServer options
type CreateServerOptions = {
  isHTTP?: boolean;
  outputFormat?: "yaml" | "json";
  skipImageDownloads?: boolean;
};

// Helper function for get_figma_data
async function getFigmaDataHandler(
  params: {
    fileKey: string;
    nodeId?: string;
    depth?: number;
  },
  figmaService: FigmaService,
  outputFormat: "yaml" | "json",
) {
  const { fileKey, nodeId: rawNodeId, depth } = params;

  // Replace - with : in nodeId for our query—Figma API expects :
  const nodeId = rawNodeId?.replace(/-/g, ":");

  Logger.log(
    `Fetching ${depth ? `${depth} layers deep` : "all layers"} of ${
      nodeId ? `node ${nodeId} from file` : `full file`
    } ${fileKey}`,
  );

  // Get raw Figma API response
  let rawApiResponse: GetFileResponse | GetFileNodesResponse;
  if (nodeId) {
    rawApiResponse = await figmaService.getRawNode(fileKey, nodeId, depth);
  } else {
    rawApiResponse = await figmaService.getRawFile(fileKey, depth);
  }

  // Use unified design extraction (handles nodes + components consistently)
  const simplifiedDesign = simplifyRawFigmaObject(rawApiResponse, allExtractors, {
    maxDepth: depth,
    afterChildren: collapseSvgContainers,
  });

  writeLogs("figma-simplified.json", simplifiedDesign);

  Logger.log(
    `Successfully extracted data: ${simplifiedDesign.nodes.length} nodes, ${
      Object.keys(simplifiedDesign.globalVars.styles).length
    } styles`,
  );

  const { nodes, globalVars, ...metadata } = simplifiedDesign;
  const result = {
    metadata,
    nodes,
    globalVars,
  };

  Logger.log(`Generating ${outputFormat.toUpperCase()} result from extracted data`);
  const formattedResult =
    outputFormat === "json" ? JSON.stringify(result, null, 2) : yaml.dump(result);

  Logger.log("Sending result to client");
  return formattedResult;
}

// Helper function for download_figma_images
async function downloadFigmaImagesHandler(
  params: {
    fileKey: string;
    nodes: Array<{
      nodeId: string;
      imageRef?: string;
      fileName: string;
      needsCropping?: boolean;
      cropTransform?: number[][];
      requiresImageDimensions?: boolean;
      filenameSuffix?: string;
    }>;
    localPath: string;
    pngScale?: number;
  },
  figmaService: FigmaService,
) {
  const { fileKey, nodes, localPath, pngScale = 2 } = params;

  // Process nodes: collect unique downloads and track which requests they satisfy
  const downloadItems = [];
  const downloadToRequests = new Map<number, string[]>();
  const seenDownloads = new Map<string, number>();

  for (const rawNode of nodes) {
    const { nodeId: rawNodeId, ...node } = rawNode;

    // Replace - with : in nodeId for our query—Figma API expects :
    const nodeId = rawNodeId?.replace(/-/g, ":");

    // Apply filename suffix if provided
    let finalFileName = node.fileName;
    if (node.filenameSuffix && !finalFileName.includes(node.filenameSuffix)) {
      const ext = finalFileName.split(".").pop();
      const nameWithoutExt = finalFileName.substring(0, finalFileName.lastIndexOf("."));
      finalFileName = `${nameWithoutExt}-${node.filenameSuffix}.${ext}`;
    }

    const downloadItem = {
      fileName: finalFileName,
      needsCropping: node.needsCropping || false,
      cropTransform: node.cropTransform,
      requiresImageDimensions: node.requiresImageDimensions || false,
    };

    if (node.imageRef) {
      // For imageRefs, check if we've already planned to download this
      const uniqueKey = `${node.imageRef}-${node.filenameSuffix || "none"}`;

      if (!node.filenameSuffix && seenDownloads.has(uniqueKey)) {
        // Already planning to download this, just add to the requests list
        const downloadIndex = seenDownloads.get(uniqueKey)!;
        const requests = downloadToRequests.get(downloadIndex)!;
        if (!requests.includes(finalFileName)) {
          requests.push(finalFileName);
        }

        // Update requiresImageDimensions if needed
        if (downloadItem.requiresImageDimensions) {
          downloadItems[downloadIndex].requiresImageDimensions = true;
        }
      } else {
        // New unique download
        const downloadIndex = downloadItems.length;
        downloadItems.push({ ...downloadItem, imageRef: node.imageRef });
        downloadToRequests.set(downloadIndex, [finalFileName]);
        seenDownloads.set(uniqueKey, downloadIndex);
      }
    } else {
      // Rendered nodes are always unique
      const downloadIndex = downloadItems.length;
      downloadItems.push({ ...downloadItem, nodeId });
      downloadToRequests.set(downloadIndex, [finalFileName]);
    }
  }

  const allDownloads = await figmaService.downloadImages(fileKey, localPath, downloadItems, {
    pngScale,
  });

  const successCount = allDownloads.filter(Boolean).length;

  // Format results with aliases
  const imagesList = allDownloads
    .map((result, index) => {
      const fileName = result.filePath.split("/").pop() || result.filePath;
      const dimensions = `${result.finalDimensions.width}x${result.finalDimensions.height}`;
      const cropStatus = result.wasCropped ? " (cropped)" : "";

      const dimensionInfo = result.cssVariables
        ? `${dimensions} | ${result.cssVariables}`
        : dimensions;

      // Show all the filenames that were requested for this download
      const requestedNames = downloadToRequests.get(index) || [fileName];
      const aliasText =
        requestedNames.length > 1
          ? ` (also requested as: ${requestedNames.filter((name: string) => name !== fileName).join(", ")})`
          : "";

      return `- ${fileName}: ${dimensionInfo}${cropStatus}${aliasText}`;
    })
    .join("\n");

  return `Downloaded ${successCount} images:\n${imagesList}`;
}

/**
 * Main factory function to create a FastMCP server
 */
export function createFastMCPServer(
  authOptions: FigmaAuthOptions,
  { isHTTP = false, outputFormat = "yaml", skipImageDownloads = false }: CreateServerOptions = {},
) {
  const figmaService = new FigmaService(authOptions);

  Logger.isHTTP = isHTTP;

  const version = process.env.NPM_PACKAGE_VERSION ?? "1.0.0";
  const server = new FastMCP({
    name: "Figma MCP Server",
    version: version as `${number}.${number}.${number}`,
  });

  // Add get_figma_data tool
  server.addTool({
    name: "get_figma_data",
    description:
      "Get comprehensive Figma file data including layout, content, visuals, and component information",
    parameters: z.object(getFigmaDataParams),
    execute: async (params) => {
      return getFigmaDataHandler(params, figmaService, outputFormat);
    },
  });

  // Add download_figma_images tool
  if (!skipImageDownloads) {
    server.addTool({
      name: "download_figma_images",
      description:
        "Download SVG and PNG images used in a Figma file based on the IDs of image or icon nodes",
      parameters: z.object(downloadFigmaImagesParams),
      execute: async (params) => {
        return downloadFigmaImagesHandler(params, figmaService);
      },
    });
  }

  return server;
}

/**
 * Start the MCP server using FastMCP framework
 */
export async function startFastMCPServer(): Promise<void> {
  // Check if we're running in stdio mode (e.g., via CLI)
  const isStdioMode = process.env.NODE_ENV === "cli" || process.argv.includes("--stdio");

  const config = getServerConfig(isStdioMode);

  const server = createFastMCPServer(config.auth, {
    isHTTP: !isStdioMode,
    outputFormat: config.outputFormat,
    skipImageDownloads: config.skipImageDownloads,
  });

  if (isStdioMode) {
    // Start in stdio mode
    server.start({
      transportType: "stdio",
    });
  } else {
    // Start in HTTP streaming mode
    console.log(`Initializing Figma MCP Server with FastMCP on ${config.host}:${config.port}...`);
    server.start({
      transportType: "httpStream",
      httpStream: {
        port: config.port,
        host: config.host,
      },
    });

    // Also start SSE server on the same port
    console.log(`Server endpoints:`);
    console.log(`  - HTTP Stream: http://${config.host}:${config.port}/mcp`);
    console.log(`  - SSE: http://${config.host}:${config.port}/sse`);
  }
}

// createFastMCPServer is already exported above
