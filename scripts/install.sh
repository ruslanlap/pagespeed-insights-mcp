#!/bin/bash

# PageSpeed Insights MCP Auto-Installation Script
# This script installs the MCP server globally and helps configure Claude Desktop

set -e

echo "🚀 Installing PageSpeed Insights MCP Server..."

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Function to print colored output
print_status() {
    echo -e "${GREEN}✓${NC} $1"
}

print_warning() {
    echo -e "${YELLOW}⚠${NC} $1"
}

print_error() {
    echo -e "${RED}✗${NC} $1"
}

print_info() {
    echo -e "${BLUE}ℹ${NC} $1"
}

# Check if Node.js is installed
if ! command -v node &> /dev/null; then
    print_error "Node.js is not installed. Please install Node.js 20+ from https://nodejs.org/"
    exit 1
fi

# Check Node.js version
NODE_VERSION=$(node -v | cut -d'v' -f2)
NODE_MAJOR=$(echo $NODE_VERSION | cut -d'.' -f1)

if [ "$NODE_MAJOR" -lt 20 ]; then
    print_error "Node.js version 20 or higher is required. Current version: $NODE_VERSION"
    exit 1
fi

print_status "Node.js version $NODE_VERSION detected"

# Install the MCP server globally
#
# The scoped package is published to GitHub Packages and requires registry
# authentication. Use the public npm package by default so the curl | bash
# quick-start works for unauthenticated users. Advanced users can override this
# value, for example:
#   PAGESPEED_INSIGHTS_MCP_PACKAGE=@ruslanlap/pagespeed-insights-mcp ./scripts/install.sh
PACKAGE_NAME="${PAGESPEED_INSIGHTS_MCP_PACKAGE:-pagespeed-insights-mcp}"
print_info "Installing ${PACKAGE_NAME} globally..."
npm install -g "${PACKAGE_NAME}"

print_status "MCP server installed successfully!"

# Locate the installed binary. npm 11 removed `npm bin`, so prefer PATH and
# fall back to the conventional global prefix bin directory.
MCP_PATH=$(command -v pagespeed-insights-mcp 2>/dev/null || true)
if [ -z "$MCP_PATH" ]; then
    NPM_PREFIX=$(npm prefix -g)
    MCP_PATH="$NPM_PREFIX/bin/pagespeed-insights-mcp"
fi

# Check if the binary exists
if [ ! -f "$MCP_PATH" ]; then
    print_error "Could not find the installed MCP binary at $MCP_PATH. Please check your npm global installation."
    exit 1
fi

print_status "MCP server binary located at: $MCP_PATH"

# Determine the operating system and config path
if [[ "$OSTYPE" == "darwin"* ]]; then
    # macOS
    CONFIG_PATH="$HOME/Library/Application Support/Claude/claude_desktop_config.json"
    PLATFORM="macOS"
elif [[ "$OSTYPE" == "msys" ]] || [[ "$OSTYPE" == "win32" ]]; then
    # Windows
    CONFIG_PATH="$APPDATA/Claude/claude_desktop_config.json"
    PLATFORM="Windows"
else
    # Linux and others
    CONFIG_PATH="$HOME/.config/claude/claude_desktop_config.json"
    PLATFORM="Linux"
fi

print_info "Detected platform: $PLATFORM"
print_info "Claude Desktop config path: $CONFIG_PATH"

# Prompt for Google API key when running interactively. In curl | bash usage,
# stdin is the downloaded script, so use an existing GOOGLE_API_KEY environment
# variable and avoid blocking or exiting on EOF.
echo
print_info "A Google API key is optional for startup and recommended for PSI quotas. CrUX requires a key."
echo "Get one at: https://console.cloud.google.com/"
echo
API_KEY="${GOOGLE_API_KEY:-}"
if [ -n "$API_KEY" ]; then
    print_status "Using GOOGLE_API_KEY from the current environment."
elif [ -t 0 ]; then
    read -r -p "Enter your Google API key (or press Enter to configure later): " API_KEY
else
    print_info "No GOOGLE_API_KEY set; generating a configuration without a key."
fi

# Create configuration snippet
CONFIG_SNIPPET=$(MCP_PATH="$MCP_PATH" GOOGLE_API_KEY="$API_KEY" node -e '
    const { MCP_PATH, GOOGLE_API_KEY } = process.env;
    const server = { command: "node", args: [MCP_PATH] };
    if (GOOGLE_API_KEY) server.env = { GOOGLE_API_KEY };
    console.log(JSON.stringify({ mcpServers: { "pagespeed-insights": server } }, null, 2));
')

echo
print_status "Installation completed!"
echo
print_info "Next steps:"
echo "1. Add the following configuration to your Claude Desktop config file:"
echo "   Config file location: $CONFIG_PATH"
echo
echo "Configuration to add:"
echo "===================="
echo "$CONFIG_SNIPPET"
echo "===================="
echo

if [ -n "$API_KEY" ]; then
    print_status "Your API key has been included in the configuration above."
else
    print_info "You can add GOOGLE_API_KEY to the MCP client config later for CrUX."
fi

echo
print_info "2. Restart Claude Desktop after updating the configuration."
echo
print_info "3. You can then ask Claude to analyze websites:"
echo '   "Analyze the performance of https://example.com"'
echo
print_status "Installation guide completed!"

# Offer to create the config directory if it doesn't exist when running interactively
CONFIG_DIR=$(dirname "$CONFIG_PATH")
if [ ! -d "$CONFIG_DIR" ] && [ -t 0 ]; then
    echo
    read -r -p "Claude config directory doesn't exist. Create it? (y/N): " CREATE_DIR
    if [[ $CREATE_DIR =~ ^[Yy]$ ]]; then
        mkdir -p "$CONFIG_DIR"
        print_status "Created config directory: $CONFIG_DIR"
    fi
fi

# Offer to create/update the config file when running interactively
if [ -n "$API_KEY" ] && [ -t 0 ]; then
    echo
    read -r -p "Would you like to automatically update your Claude Desktop config? (y/N): " UPDATE_CONFIG
    if [[ $UPDATE_CONFIG =~ ^[Yy]$ ]]; then
        if [ -f "$CONFIG_PATH" ]; then
            # Backup existing config
            cp "$CONFIG_PATH" "$CONFIG_PATH.backup"
            print_status "Backed up existing config to $CONFIG_PATH.backup"
        fi
        
        # Create or update config
        echo "$CONFIG_SNIPPET" > "$CONFIG_PATH"
        print_status "Updated Claude Desktop configuration!"
        print_warning "Please restart Claude Desktop to apply changes."
    fi
fi
