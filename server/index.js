require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const axios = require('axios');
const { generationConfig, answerText } = require('./gemini');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(bodyParser.json({ limit: '50mb' })); // Increase limit for large JSON uploads
app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));
app.use(express.static(path.join(__dirname, '../public')));

// Helper function to normalize artist names (removes diacritics/accents)
// This makes "Beyoncé" === "Beyonce", "Motörhead" === "Motorhead", etc.
function normalizeArtistName(name) {
  return name
    .normalize('NFD') // Decompose combined characters
    .replace(/[\u0300-\u036f]/g, '') // Remove diacritics
    .toLowerCase()
    .trim();
}

// Helper function to get provider name from model ID
function getProviderName(modelId) {
  if (!modelId) return 'unknown';
  if (modelId.startsWith('gemini')) return 'google';
  if (modelId.startsWith('claude')) return 'anthropic';
  if (modelId.startsWith('gpt') || modelId.startsWith('o')) return 'openai';
  if (modelId.startsWith('grok')) return 'xai';
  return 'unknown';
}

// Path to artist styles JSON file
// Use Railway volume if available, otherwise use local file
const VOLUME_PATH = process.env.RAILWAY_VOLUME_MOUNT_PATH || __dirname;
const ARTISTS_FILE = path.join(VOLUME_PATH, 'artist_styles.json');
const FALLBACK_FILE = path.join(__dirname, '../artist_styles.json');

// Prompt files
const ARTIST_PROMPT_FILE = path.join(VOLUME_PATH, 'artist_prompt.txt');
const SONG_PROMPT_FILE = path.join(VOLUME_PATH, 'song_prompt.txt');
const FALLBACK_ARTIST_PROMPT = path.join(__dirname, '../artist_prompt.txt');
const FALLBACK_SONG_PROMPT = path.join(__dirname, '../song_prompt.txt');

// Feedback storage (user prompt fixes)
const FEEDBACK_FILE = path.join(VOLUME_PATH, 'feedback.json');
const FALLBACK_FEEDBACK_FILE = path.join(__dirname, '../feedback.json');

// Initialize: Copy from fallback if volume file doesn't exist
if (process.env.RAILWAY_VOLUME_MOUNT_PATH && !fsSync.existsSync(ARTISTS_FILE)) {
  console.log('Initializing artist_styles.json in Railway volume...');
  try {
    if (fsSync.existsSync(FALLBACK_FILE)) {
      fsSync.copyFileSync(FALLBACK_FILE, ARTISTS_FILE);
      console.log('Copied artist_styles.json to volume');
    }
  } catch (error) {
    console.error('Error copying to volume:', error.message);
  }
}

// Initialize: Copy prompt files to volume if they don't exist
if (process.env.RAILWAY_VOLUME_MOUNT_PATH) {
  if (!fsSync.existsSync(ARTIST_PROMPT_FILE) && fsSync.existsSync(FALLBACK_ARTIST_PROMPT)) {
    fsSync.copyFileSync(FALLBACK_ARTIST_PROMPT, ARTIST_PROMPT_FILE);
    console.log('Copied artist_prompt.txt to volume');
  }
  if (!fsSync.existsSync(SONG_PROMPT_FILE) && fsSync.existsSync(FALLBACK_SONG_PROMPT)) {
    fsSync.copyFileSync(FALLBACK_SONG_PROMPT, SONG_PROMPT_FILE);
    console.log('Copied song_prompt.txt to volume');
  }

  // Initialize feedback file in volume (if fallback exists)
  if (!fsSync.existsSync(FEEDBACK_FILE) && fsSync.existsSync(FALLBACK_FEEDBACK_FILE)) {
    try {
      fsSync.copyFileSync(FALLBACK_FEEDBACK_FILE, FEEDBACK_FILE);
      console.log('Copied feedback.json to volume');
    } catch (err) {
      console.error('Error copying feedback file:', err.message);
    }
  }
}

// Path to the API keys directory
const API_KEYS_DIR = path.join(__dirname, '../api_keys');

// Create the api_keys directory if it doesn't exist
if (!fsSync.existsSync(API_KEYS_DIR)) {
  fsSync.mkdirSync(API_KEYS_DIR, { recursive: true });
  console.log('Created api_keys directory');
}

// Function to get the API key file path for a provider
function getApiKeyFilePath(provider) {
  let providerName = 'default';
  if (provider.startsWith('gemini')) {
    providerName = 'google';
  } else if (provider.startsWith('claude')) {
    providerName = 'anthropic';
  } else if (provider.startsWith('gpt') || provider.startsWith('o')) {
    providerName = 'openai';
  } else if (provider.startsWith('grok')) {
    providerName = 'xai';
  }

  return path.join(API_KEYS_DIR, `${providerName}_api_key.txt`);
}

// Function to load an API key for a provider from file system
function loadApiKey(provider) {
  const apiKeyFile = getApiKeyFilePath(provider);
  try {
    if (fsSync.existsSync(apiKeyFile)) {
      const apiKey = fsSync.readFileSync(apiKeyFile, 'utf8').trim();
      console.log(`API key loaded from file for ${provider}`);
      return apiKey;
    }
  } catch (error) {
    console.error(`Error loading API key from file for ${provider}:`, error.message);
  }

  return '';
}

// Helper function to read artists data
async function readArtists() {
  try {
    const data = await fs.readFile(ARTISTS_FILE, 'utf-8');
    return JSON.parse(data);
  } catch (error) {
    console.error('Error reading artists file:', error.message);
    return { enabled: true, artists: {} };
  }
}

// Helper function to write artists data
async function writeArtists(data) {
  try {
    await fs.writeFile(ARTISTS_FILE, JSON.stringify(data, null, 2), 'utf-8');
    return true;
  } catch (error) {
    console.error('Error writing artists file:', error.message);
    return false;
  }
}

// Helper function to read prompt file
async function readPrompt(type) {
  try {
    const promptFile = type === 'artist' ? ARTIST_PROMPT_FILE : SONG_PROMPT_FILE;
    const fallbackFile = type === 'artist' ? FALLBACK_ARTIST_PROMPT : FALLBACK_SONG_PROMPT;

    // Try volume file first
    if (fsSync.existsSync(promptFile)) {
      const data = await fs.readFile(promptFile, 'utf-8');
      return data;
    }

    // Fall back to local file
    if (fsSync.existsSync(fallbackFile)) {
      const data = await fs.readFile(fallbackFile, 'utf-8');
      return data;
    }

    return null;
  } catch (error) {
    console.error(`Error reading ${type} prompt file:`, error.message);
    return null;
  }
}

// Helper function to write prompt file
async function writePrompt(type, content) {
  try {
    const promptFile = type === 'artist' ? ARTIST_PROMPT_FILE : SONG_PROMPT_FILE;
    await fs.writeFile(promptFile, content, 'utf-8');
    return true;
  } catch (error) {
    console.error(`Error writing ${type} prompt file:`, error.message);
    return false;
  }
}

// Feedback helpers
async function readFeedbacks() {
  try {
    if (fsSync.existsSync(FEEDBACK_FILE)) {
      const data = await fs.readFile(FEEDBACK_FILE, 'utf-8');
      return JSON.parse(data);
    }

    if (fsSync.existsSync(FALLBACK_FEEDBACK_FILE)) {
      const data = await fs.readFile(FALLBACK_FEEDBACK_FILE, 'utf-8');
      return JSON.parse(data);
    }
  } catch (error) {
    console.error('Error reading feedback file:', error.message);
  }

  return { items: [] };
}

async function writeFeedbacks(data) {
  try {
    const payload = data || { items: [] };
    await fs.writeFile(FEEDBACK_FILE, JSON.stringify(payload, null, 2), 'utf-8');
    return true;
  } catch (error) {
    console.error('Error writing feedback file:', error.message);
    return false;
  }
}

function findArtistKey(targetName, data) {
  const normalizedTarget = normalizeArtistName(targetName);
  const entries = Object.keys(data.artists || {});
  for (const key of entries) {
    if (normalizeArtistName(key) === normalizedTarget) {
      return key;
    }
  }
  return null;
}

// Function to call the Gemini API
async function callGeminiAPI(model, apiKey, prompt, temperature = 0.7, maxTokens = 500, options) {
  const geminiEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const geminiPayload = {
    contents: [
      {
        role: "user",
        parts: [
          { text: prompt }
        ]
      }
    ],
    generationConfig: generationConfig(model, temperature, maxTokens, options)
  };

  console.log(`--- Sending Prompt to Gemini (${model}) ---`);

  const response = await axios.post(
    geminiEndpoint,
    geminiPayload,
    {
      headers: {
        'x-goog-api-key': apiKey,
        'Content-Type': 'application/json'
      }
    }
  );

  return answerText(response.data) || "Error: No content generated.";
}

// Function to call the Claude API
async function callClaudeAPI(model, apiKey, prompt, temperature = 0.7, maxTokens = 500) {
  const claudeEndpoint = 'https://api.anthropic.com/v1/messages';

  const claudePayload = {
    model: model,
    messages: [
      {
        role: "user",
        content: prompt
      }
    ],
    max_tokens: maxTokens,
    temperature: temperature
  };

  console.log(`--- Sending Prompt to Claude (${model}) ---`);

  const response = await axios.post(
    claudeEndpoint,
    claudePayload,
    {
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      }
    }
  );

  return response.data.content?.[0]?.text || "Error: No content generated.";
}

// Function to call the OpenAI API
async function callOpenAIAPI(model, apiKey, prompt, temperature = 0.7, maxTokens = 500) {
  const openaiEndpoint = 'https://api.openai.com/v1/chat/completions';

  const openaiPayload = {
    model: model,
    messages: [
      {
        role: "user",
        content: prompt
      }
    ],
    max_tokens: maxTokens,
    temperature: temperature
  };

  console.log(`--- Sending Prompt to OpenAI (${model}) ---`);

  const response = await axios.post(
    openaiEndpoint,
    openaiPayload,
    {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      }
    }
  );

  return response.data.choices?.[0]?.message?.content || "Error: No content generated.";
}

// Function to call the X.AI Grok API (OpenAI-compatible)
async function callGrokAPI(model, apiKey, prompt, temperature = 0.7, maxTokens = 500) {
  const grokEndpoint = 'https://api.x.ai/v1/chat/completions';

  const grokPayload = {
    model: model,
    messages: [
      {
        role: "user",
        content: prompt
      }
    ],
    max_tokens: maxTokens,
    temperature: temperature
  };

  console.log(`--- Sending Prompt to Grok (${model}) ---`);

  const response = await axios.post(
    grokEndpoint,
    grokPayload,
    {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      }
    }
  );

  return response.data.choices?.[0]?.message?.content || "Error: No content generated.";
}

// Function to call the appropriate LLM API based on the provider
async function callLLMAPI(provider, apiKey, prompt, temperature = 0.7, maxTokens = 500, options) {
  if (provider.startsWith('gemini')) {
    return await callGeminiAPI(provider, apiKey, prompt, temperature, maxTokens, options);
  } else if (provider.startsWith('claude')) {
    return await callClaudeAPI(provider, apiKey, prompt, temperature, maxTokens);
  } else if (provider.startsWith('gpt') || provider.startsWith('o')) {
    return await callOpenAIAPI(provider, apiKey, prompt, temperature, maxTokens);
  } else if (provider.startsWith('grok')) {
    return await callGrokAPI(provider, apiKey, prompt, temperature, maxTokens);
  } else {
    throw new Error(`Unsupported LLM provider: ${provider}`);
  }
}

// API Routes

// ⚠️ SECURITY NOTE FOR USERS:
// This server NEVER saves or logs API keys from extension users!
// - Extension users' API keys are stored ONLY in their browser (chrome.storage.local)
// - API keys are sent with each request but used ONLY in-memory for the API call
// - API keys are NEVER logged, saved to disk, or accessible to the admin
// - The server acts as a pass-through proxy to Google/Anthropic/OpenAI/X.AI
// - You can verify this in the open-source code
// - The /save-api-key endpoint below is ONLY for admin use (requires admin password)

// Admin-only endpoint to save API keys to file (NOT used by extension)
// This is ONLY for the admin panel and requires admin password
app.post('/save-api-key', async (req, res) => {
  try {
    const { provider, apiKey, password } = req.body;

    // Requires admin password - extensions don't use this
    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!provider || !apiKey) {
      return res.status(400).json({ error: 'Provider and API key are required' });
    }

    const apiKeyFile = getApiKeyFilePath(provider);
    fsSync.writeFileSync(apiKeyFile, apiKey, 'utf8');

    console.log(`[Admin] API key saved to file for ${provider}`);
    res.json({ message: 'API key saved successfully' });

  } catch (error) {
    console.error('[Admin] Error saving API key:', error.message);
    res.status(500).json({ error: 'Failed to save API key' });
  }
});

// Get system prompt for AI generation (without exposing full implementation details)
// Returns the prompt template that extensions can use to call AI APIs directly
app.get('/api/get-prompt', async (req, res) => {
  try {
    const { artistName, type } = req.query;

    if (!artistName) {
      return res.status(400).json({ error: 'Artist/song name is required' });
    }

    const isArtist = !type || type === 'artist';

    // Read prompt from file
    let promptTemplate = await readPrompt(isArtist ? 'artist' : 'song');

    if (!promptTemplate) {
      return res.status(500).json({ error: 'Prompt file not found' });
    }

    // Replace placeholder with actual name
    const placeholder = isArtist ? '{ARTIST_NAME}' : '{SONG_NAME}';
    const systemPrompt = promptTemplate.replace(placeholder, artistName);

    res.json({ prompt: systemPrompt });

  } catch (error) {
    console.error('[Get Prompt] Error:', error.message);
    res.status(500).json({ error: 'Failed to generate prompt' });
  }
});

// Get all artists
app.get('/api/artists', async (req, res) => {
  try {
    const data = await readArtists();
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch artists' });
  }
});

// Public endpoint for syncing data between apps (read-only, no auth required)
// Returns the raw artist_styles.json file with proper CORS headers
app.get('/api/sync/artist_styles', async (req, res) => {
  try {
    const data = await readArtists();

    // Set cache control headers to allow clients to cache for a short time
    res.set('Cache-Control', 'public, max-age=60'); // Cache for 1 minute
    res.set('Last-Modified', new Date().toUTCString());

    // Return the full data
    res.json({
      success: true,
      lastUpdated: new Date().toISOString(),
      data: data
    });
  } catch (error) {
    console.error('[Sync] Error:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch data'
    });
  }
});

// Get single artist
app.get('/api/artists/:name', async (req, res) => {
  try {
    const data = await readArtists();
    const artistName = decodeURIComponent(req.params.name);

    if (data.artists[artistName]) {
      res.json({ name: artistName, style: data.artists[artistName] });
    } else {
      res.status(404).json({ error: 'Artist not found' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch artist' });
  }
});

// Add or update artist (requires password)
app.post('/api/artists', async (req, res) => {
  try {
    const { name, style, password } = req.body;

    // Simple password authentication
    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!name || !style) {
      return res.status(400).json({ error: 'Name and style are required' });
    }

    const data = await readArtists();

    // Check for case-insensitive + diacritic-insensitive duplicates
    const existingArtists = Object.keys(data.artists);
    const nameNormalized = normalizeArtistName(name);
    let actualKey = name; // The key to use (preserve original case if updating)

    for (const existingName of existingArtists) {
      if (normalizeArtistName(existingName) === nameNormalized) {
        // Found a match (normalized comparison)
        // Use the existing key to update it (preserve original capitalization)
        actualKey = existingName;
        console.log(`[Update] Updating existing artist: "${existingName}" (matched "${name}")`);
        break;
      }
    }

    // Save with the actual key (either original or found match)
    data.artists[actualKey] = style;

    // Add timestamp metadata
    if (!data.metadata) {
      data.metadata = {};
    }
    data.metadata[actualKey] = {
      timestamp: Date.now(),
      lastModified: new Date().toISOString()
    };

    const success = await writeArtists(data);

    if (success) {
      res.json({ message: 'Artist added/updated successfully', name: actualKey, style });
    } else {
      res.status(500).json({ error: 'Failed to save artist' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to add/update artist' });
  }
});

// Delete artist (requires password)
app.delete('/api/artists/:name', async (req, res) => {
  try {
    const { password } = req.body;

    // Simple password authentication
    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const artistName = decodeURIComponent(req.params.name);
    const data = await readArtists();

    if (data.artists[artistName]) {
      delete data.artists[artistName];
      const success = await writeArtists(data);

      if (success) {
        res.json({ message: 'Artist deleted successfully' });
      } else {
        res.status(500).json({ error: 'Failed to delete artist' });
      }
    } else {
      res.status(404).json({ error: 'Artist not found' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete artist' });
  }
});

// ========== SONGS API ENDPOINTS ==========

// Add or update song (requires password)
app.post('/api/songs', async (req, res) => {
  try {
    const { name, style, password } = req.body;

    // Simple password authentication
    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!name || !style) {
      return res.status(400).json({ error: 'Name and style are required' });
    }

    const data = await readArtists();

    // Initialize songs object if it doesn't exist
    if (!data.songs) {
      data.songs = {};
    }

    // Check for case-insensitive + diacritic-insensitive duplicates
    const existingSongs = Object.keys(data.songs);
    const nameNormalized = normalizeArtistName(name);
    let actualKey = name; // The key to use (preserve original case if updating)

    for (const existingName of existingSongs) {
      if (normalizeArtistName(existingName) === nameNormalized) {
        // Found a match (normalized comparison)
        // Use the existing key to update it (preserve original capitalization)
        actualKey = existingName;
        console.log(`[Update] Updating existing song: "${existingName}" (matched "${name}")`);
        break;
      }
    }

    // Save with the actual key (either original or found match)
    data.songs[actualKey] = style;

    // Add timestamp metadata
    if (!data.metadata) {
      data.metadata = {};
    }
    if (!data.metadata.songs) {
      data.metadata.songs = {};
    }
    data.metadata.songs[actualKey] = {
      timestamp: Date.now(),
      lastModified: new Date().toISOString()
    };

    const success = await writeArtists(data);

    if (success) {
      res.json({ message: 'Song added/updated successfully', name: actualKey, style });
    } else {
      res.status(500).json({ error: 'Failed to save song' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to add/update song' });
  }
});

// Delete song (requires password)
app.delete('/api/songs/:name', async (req, res) => {
  try {
    const { password } = req.body;

    // Simple password authentication
    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const songName = decodeURIComponent(req.params.name);
    const data = await readArtists();

    if (!data.songs) {
      data.songs = {};
    }

    if (data.songs[songName]) {
      delete data.songs[songName];
      const success = await writeArtists(data);

      if (success) {
        res.json({ message: 'Song deleted successfully' });
      } else {
        res.status(500).json({ error: 'Failed to delete song' });
      }
    } else {
      res.status(404).json({ error: 'Song not found' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete song' });
  }
});

// Toggle enabled status
app.post('/api/toggle', async (req, res) => {
  try {
    const { password } = req.body;

    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const data = await readArtists();
    data.enabled = !data.enabled;

    const success = await writeArtists(data);

    if (success) {
      res.json({ enabled: data.enabled });
    } else {
      res.status(500).json({ error: 'Failed to toggle status' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to toggle status' });
  }
});

// Contribute endpoint - allows users to submit new artists or songs
app.post('/api/contribute', async (req, res) => {
  try {
    const { type, artist, song, style } = req.body;
    const isArtist = type === 'artist';
    const entryName = isArtist ? artist : song;

    if (!entryName || !style) {
      return res.status(400).json({ error: `${isArtist ? 'Artist' : 'Song'} name and style are required` });
    }

    // Read current data
    const data = await readArtists();

    // Ensure songs object exists
    if (!data.songs) {
      data.songs = {};
    }

    // Check if entry already exists (case-insensitive + diacritic-insensitive)
    const entryNormalized = normalizeArtistName(entryName);
    const collection = isArtist ? data.artists : data.songs;
    const existingEntries = Object.keys(collection);

    for (const existingName of existingEntries) {
      if (normalizeArtistName(existingName) === entryNormalized) {
        console.log(`[Contribute] Blocked duplicate ${type}: "${entryName}" (exists as "${existingName}")`);
        return res.status(409).json({
          error: `${isArtist ? 'Artist' : 'Song'} already exists in database as "${existingName}"`
        });
      }
    }

    // Add the new entry
    if (isArtist) {
      data.artists[entryName] = style;
    } else {
      data.songs[entryName] = style;
    }

    // Add timestamp metadata
    if (!data.metadata) {
      data.metadata = {};
    }
    if (!isArtist && !data.metadata.songs) {
      data.metadata.songs = {};
    }

    const metadataKey = isArtist ? entryName : `songs.${entryName}`;
    if (isArtist) {
      data.metadata[entryName] = {
        timestamp: Date.now(),
        lastModified: new Date().toISOString()
      };
    } else {
      data.metadata.songs[entryName] = {
        timestamp: Date.now(),
        lastModified: new Date().toISOString()
      };
    }

    // Save to file
    const success = await writeArtists(data);

    if (success) {
      console.log(`[Contribute] New ${type} added: ${entryName}`);
      res.json({
        success: true,
        message: 'Thank you for contributing!',
        name: entryName,
        style
      });
    } else {
      res.status(500).json({ error: `Failed to save ${type}` });
    }

  } catch (error) {
    console.error('[Contribute] Error:', error.message);
    res.status(500).json({ error: 'Failed to submit artist' });
  }
});

// User feedback endpoints (prompt corrections)
app.post('/api/feedback', async (req, res) => {
  try {
    const { artist, originalPrompt, suggestedPrompt, source = 'extension' } = req.body;

    if (!artist || !suggestedPrompt) {
      return res.status(400).json({ error: 'Artist name and suggested prompt are required' });
    }

    const feedbackData = await readFeedbacks();
    const artistsData = await readArtists();

    const matchedKey = findArtistKey(artist, artistsData);
    const artistName = matchedKey || artist;
    const currentPrompt = matchedKey ? artistsData.artists[matchedKey] : '';

    const newFeedback = {
      id: `fb_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
      artist: artistName,
      originalPrompt: originalPrompt || currentPrompt || '',
      suggestedPrompt,
      status: 'pending',
      source,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    feedbackData.items = feedbackData.items || [];
    feedbackData.items.unshift(newFeedback);

    const saved = await writeFeedbacks(feedbackData);
    if (!saved) {
      return res.status(500).json({ error: 'Failed to save feedback' });
    }

    res.json({ success: true, message: 'Feedback received', id: newFeedback.id });
  } catch (error) {
    console.error('[Feedback] Error:', error.message);
    res.status(500).json({ error: 'Failed to submit feedback' });
  }
});

app.get('/api/feedback', async (req, res) => {
  try {
    const password = req.headers['x-admin-password'] || req.query.password;
    const statusFilter = req.query.status;

    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const feedbackData = await readFeedbacks();
    let items = feedbackData.items || [];

    if (statusFilter) {
      items = items.filter(item => item.status === statusFilter);
    }

    const sorted = items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    res.json({ items: sorted });
  } catch (error) {
    console.error('[Feedback] Error:', error.message);
    res.status(500).json({ error: 'Failed to fetch feedback' });
  }
});

app.post('/api/feedback/:id/approve', async (req, res) => {
  try {
    const password = req.headers['x-admin-password'] || req.body.password;
    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const feedbackId = req.params.id;
    const feedbackData = await readFeedbacks();
    const items = feedbackData.items || [];
    const target = items.find(item => item.id === feedbackId);

    if (!target) {
      return res.status(404).json({ error: 'Feedback not found' });
    }

    const artistsData = await readArtists();
    const artistKey = findArtistKey(target.artist, artistsData) || target.artist;

    if (!artistsData.artists) {
      artistsData.artists = {};
    }

    artistsData.artists[artistKey] = target.suggestedPrompt;
    target.status = 'approved';
    target.updatedAt = Date.now();

    const savedFeedback = await writeFeedbacks(feedbackData);
    const savedArtists = await writeArtists(artistsData);

    if (savedFeedback && savedArtists) {
      return res.json({ success: true, message: 'Feedback approved and prompt updated' });
    }

    res.status(500).json({ error: 'Failed to save changes' });
  } catch (error) {
    console.error('[Feedback] Approve error:', error.message);
    res.status(500).json({ error: 'Failed to approve feedback' });
  }
});

app.post('/api/feedback/:id/ignore', async (req, res) => {
  try {
    const password = req.headers['x-admin-password'] || req.body.password;
    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const feedbackId = req.params.id;
    const feedbackData = await readFeedbacks();
    const target = (feedbackData.items || []).find(item => item.id === feedbackId);

    if (!target) {
      return res.status(404).json({ error: 'Feedback not found' });
    }

    target.status = 'ignored';
    target.updatedAt = Date.now();

    const saved = await writeFeedbacks(feedbackData);
    if (saved) {
      return res.json({ success: true, message: 'Feedback ignored' });
    }

    res.status(500).json({ error: 'Failed to update feedback' });
  } catch (error) {
    console.error('[Feedback] Ignore error:', error.message);
    res.status(500).json({ error: 'Failed to ignore feedback' });
  }
});

app.post('/api/feedback/bulk', async (req, res) => {
  try {
    const password = req.headers['x-admin-password'] || req.body.password;
    const { action, status = 'pending' } = req.body;

    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!['approve', 'ignore'].includes(action)) {
      return res.status(400).json({ error: 'Action must be approve or ignore' });
    }

    const feedbackData = await readFeedbacks();
    const items = feedbackData.items || [];
    const targets = status ? items.filter(item => item.status === status) : items;

    if (targets.length === 0) {
      return res.json({ success: true, updated: 0, message: 'No feedback entries to update' });
    }

    let artistsData = null;
    if (action === 'approve') {
      artistsData = await readArtists();
      if (!artistsData.artists) {
        artistsData.artists = {};
      }
    }

    targets.forEach(item => {
      item.status = action === 'approve' ? 'approved' : 'ignored';
      item.updatedAt = Date.now();

      if (action === 'approve') {
        const artistKey = findArtistKey(item.artist, artistsData) || item.artist;
        artistsData.artists[artistKey] = item.suggestedPrompt;
      }
    });

    const savedFeedback = await writeFeedbacks(feedbackData);
    const savedArtists = action === 'approve' ? await writeArtists(artistsData) : true;

    if (savedFeedback && savedArtists) {
      return res.json({ success: true, updated: targets.length, action });
    }

    res.status(500).json({ error: 'Failed to save changes' });
  } catch (error) {
    console.error('[Feedback] Bulk error:', error.message);
    res.status(500).json({ error: 'Failed to process feedback bulk action' });
  }
});

// Generate endpoint - for extension popup (simpler version)
app.post('/api/generate', async (req, res) => {
  try {
    const { prompt, llmProvider, apiKey } = req.body;

    if (!prompt) {
      return res.status(400).json({ error: 'Prompt is required' });
    }

    if (!apiKey) {
      return res.status(400).json({ error: 'API key is required' });
    }

    const provider = llmProvider || 'gemini-2.0-flash';

    console.log(`[Generate] Processing request with ${provider} (API key provided by user)`);

    // SECURITY: API key is used here but NEVER logged or saved
    const result = await callLLMAPI(provider, apiKey, prompt, 0.7, 500, req.body);

    res.json({
      success: true,
      result: result.trim()
    });

  } catch (error) {
    console.error('[Generate] Error:', error.message || 'Generation failed');
    let errorMessage = error.message || 'Generation failed';
    let detailedError = null;

    if (error.response) {
      // SECURITY: Don't log full response.data as it may contain sensitive info
      console.error(`[Generate] API Error: Status ${error.response.status}`);
      const apiError = error.response.data;

      // Google Gemini errors
      if (apiError.error?.message) {
        errorMessage = apiError.error.message;
      }
      // Anthropic errors
      else if (apiError.error?.type) {
        errorMessage = `${apiError.error.type}: ${apiError.error.message || 'Unknown error'}`;
      }
      // OpenAI errors
      else if (apiError.error) {
        errorMessage = apiError.error.message || 'API error';
      }

      // Add status code if available
      if (error.response.status) {
        detailedError = `[${error.response.status}] ${errorMessage}`;
      }
    }

    res.status(500).json({
      error: detailedError || errorMessage
      // SECURITY: Don't send full error.response.data to client
    });
  }
});

// AI Style Generator - Generate artist or song style description using LLM
app.post('/api/generate-style', async (req, res) => {
  try {
    const { artistName, password, llmProvider: llmProviderFromReq, apiKey: apiKeyFromReq, type } = req.body;

    // Password optional - only check if provided (for admin panel use)
    // If no password provided, it's from extension popup (read-only generation)
    if (password && password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!artistName) {
      return res.status(400).json({ error: 'Name is required' });
    }

    const llmProvider = llmProviderFromReq || 'gemini-2.0-flash'; // Default model
    let apiKey = apiKeyFromReq;
    const isArtist = !type || type === 'artist';

    // API key is required from the client
    if (!apiKey) {
      return res.status(400).json({
        error: `API key is required. Please enter your API key in the admin panel.`
      });
    }

    console.log(`[Generate-Style] Processing request for ${isArtist ? 'artist' : 'song'} "${artistName}" using ${llmProvider}`);

    // Read prompt from file
    let promptTemplate = await readPrompt(isArtist ? 'artist' : 'song');

    if (!promptTemplate) {
      return res.status(500).json({ error: 'Prompt file not found' });
    }

    // Replace placeholder with actual name
    const placeholder = isArtist ? '{ARTIST_NAME}' : '{SONG_NAME}';
    const systemPrompt = promptTemplate.replace(placeholder, artistName);

    let generatedStyle = '';

    try {
      generatedStyle = await callLLMAPI(llmProvider, apiKey, systemPrompt, 0.7, 500, req.body);

      // Clean up the generated style (remove quotes, extra whitespace)
      generatedStyle = generatedStyle.replace(/^["']|["']$/g, '').trim();

      console.log(`[AI Generator] Generated style for ${artistName}: ${generatedStyle}`);

      res.json({
        artistName,
        generatedStyle,
        provider: llmProvider
      });

    } catch (error) {
      console.error('[AI Generator] Error:', error.message || 'Failed to generate style');
      let errorMessage = error.message || 'Failed to generate style';
      let detailedError = null;

      if (error.response) {
        // SECURITY: Don't log full response.data as it may contain sensitive info
        console.error(`[AI Generator] API Error: Status ${error.response.status}`);
        const apiError = error.response.data;

        // Google Gemini errors
        if (apiError.error?.message) {
          errorMessage = apiError.error.message;
        }
        // Anthropic errors
        else if (apiError.error?.type) {
          errorMessage = `${apiError.error.type}: ${apiError.error.message || 'Unknown error'}`;
        }
        // OpenAI errors
        else if (apiError.error) {
          errorMessage = apiError.error.message || 'API error';
        }

        // Add status code
        if (error.response.status) {
          detailedError = `[${error.response.status}] ${errorMessage}`;
        }
      }

      res.status(500).json({
        error: detailedError || errorMessage
        // SECURITY: Don't send full error.response.data
      });
    }

  } catch (error) {
    console.error('[AI Generator] Error:', error.message || 'Failed to generate style');
    res.status(500).json({ error: error.message || 'Failed to generate style' });
  }
});

// JSON Management Endpoints (requires password)

// Get raw JSON file for editing
app.get('/api/json/raw', async (req, res) => {
  try {
    const data = await readArtists();
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: 'Failed to read JSON' });
  }
});

// Upload/Replace entire JSON file (requires password)
app.post('/api/json/upload', async (req, res) => {
  try {
    const { password, jsonData } = req.body;

    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!jsonData || typeof jsonData !== 'object') {
      return res.status(400).json({ error: 'Invalid JSON data' });
    }

    // Validate structure
    if (!jsonData.artists || typeof jsonData.artists !== 'object') {
      return res.status(400).json({ error: 'Invalid JSON structure - missing artists object' });
    }

    // Create backup before replacing
    const currentData = await readArtists();
    const backupFile = path.join(VOLUME_PATH, `artist_styles_backup_${Date.now()}.json`);
    await fs.writeFile(backupFile, JSON.stringify(currentData, null, 2), 'utf-8');
    console.log('[JSON Upload] Backup created:', backupFile);

    // Write new data
    const success = await writeArtists(jsonData);

    if (success) {
      res.json({
        message: 'JSON uploaded successfully',
        artistCount: Object.keys(jsonData.artists).length,
        backupFile: backupFile
      });
    } else {
      res.status(500).json({ error: 'Failed to write JSON' });
    }
  } catch (error) {
    console.error('[JSON Upload] Error:', error.message);
    res.status(500).json({ error: 'Failed to upload JSON' });
  }
});

// Clear all artists (requires password and confirmation)
app.post('/api/json/clear', async (req, res) => {
  try {
    const { password, confirm } = req.body;

    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (confirm !== 'DELETE_ALL_ARTISTS') {
      return res.status(400).json({ error: 'Confirmation required' });
    }

    // Create backup before clearing
    const currentData = await readArtists();
    const backupFile = path.join(VOLUME_PATH, `artist_styles_backup_${Date.now()}.json`);
    await fs.writeFile(backupFile, JSON.stringify(currentData, null, 2), 'utf-8');
    console.log('[JSON Clear] Backup created:', backupFile);

    // Clear all artists
    const clearedData = {
      enabled: currentData.enabled,
      artists: {},
      metadata: {}
    };

    const success = await writeArtists(clearedData);

    if (success) {
      res.json({
        message: 'All artists cleared',
        backupFile: backupFile
      });
    } else {
      res.status(500).json({ error: 'Failed to clear artists' });
    }
  } catch (error) {
    console.error('[JSON Clear] Error:', error.message);
    res.status(500).json({ error: 'Failed to clear artists' });
  }
});

// Serve admin panel
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/admin.html'));
});

// Health check endpoint for Railway
// ========== PROMPT MANAGEMENT ENDPOINTS ==========

// Get prompts (read-only, no auth)
app.get('/api/prompts', async (req, res) => {
  try {
    const artistPrompt = await readPrompt('artist');
    const songPrompt = await readPrompt('song');

    res.json({
      artist: artistPrompt || '',
      song: songPrompt || ''
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to read prompts' });
  }
});

// Update prompt (requires password)
app.post('/api/prompts', async (req, res) => {
  try {
    const { type, content, password } = req.body;

    if (password !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!type || !content) {
      return res.status(400).json({ error: 'Type and content are required' });
    }

    if (type !== 'artist' && type !== 'song') {
      return res.status(400).json({ error: 'Type must be "artist" or "song"' });
    }

    const success = await writePrompt(type, content);

    if (success) {
      res.json({ message: `${type} prompt updated successfully` });
    } else {
      res.status(500).json({ error: 'Failed to save prompt' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to update prompt' });
  }
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Start server
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Admin panel: http://localhost:${PORT}`);
  console.log(`API endpoint: http://localhost:${PORT}/api/artists`);
});
