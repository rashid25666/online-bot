import "dotenv/config";
import {
  Client,
  Events,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} from "discord.js";

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;

if (!TOKEN || !CLIENT_ID) {
  console.error("❌ يجب تعيين DISCORD_TOKEN و DISCORD_CLIENT_ID في ملف .env");
  process.exit(1);
}

// ========== البيانات ==========
const POSITIONS = ["CF", "LW", "RW", "CM", "GK"];
const SCRIM_DURATION_MS = 10 * 60 * 1000;
const activeScrims = new Map();
const channelScrim = new Map();

const RARITY_CHARACTERS = {
  "RARE": ["Isagi", "Gagamaru", "Chigiri"],
  "EPIC": ["Kurona", "Otoya", "Raichi", "Karasu"],
  "LEGENDARY": ["Ness", "Kiyora", "Nagi", "Hirori", "Bachira", "King"],
  "MYTHIC": ["Shidou", "Reo", "Aiku", "Rin", "Charles", "Yukimiya", "Kunigami"],
  "WORLDCLASS": ["Sae", "Don Lorenzo", "Kaiser"],
  "MASTERCLASS": ["Loki", "Lavinho"],
  "LIMITEDS": [
    "Elf Emperor", "Easter Yukimiya", "Reaper Sae", "Skeleton Nagi",
    "Phantom Isagi", "Demon Shidou", "Firework Bachira", "Subzero Loki", "Krampus Barou",
  ],
};

// ========== بناء الرسالة ==========
function buildScrimContent(session) {
  const lines = ["# Scrim!", "**Choose your position**", ""];
  for (const pos of POSITIONS) {
    const entry = session.positions[pos];
    if (entry) {
      const char = entry.character ? ` (${entry.character})` : " (Choosing character...)";
      lines.push(`**${pos} :** <@${entry.userId}>${char}`);
    } else {
      lines.push(`**${pos} :**`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function buildScrimComponents(sessionId) {
  const positionSelect = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`scrim_position:${sessionId}`)
      .setPlaceholder("...اختر المركز")
      .addOptions(POSITIONS.map((p) => ({ label: p, value: p })))
  );

  const buttons = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`scrim_change_char:${sessionId}`)
      .setLabel("تغيير الشخصية")
      .setEmoji("🔄")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`scrim_leave:${sessionId}`)
      .setLabel("Leave Position")
      .setEmoji("🚪")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`scrim_kick:${sessionId}`)
      .setLabel("Kick Player")
      .setStyle(ButtonStyle.Danger)
  );

  return [positionSelect, buttons];
}

function buildRaritySelect(sessionId, position) {
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`scrim_rarity_select:${sessionId}:${position}`)
      .setPlaceholder("اختر فئة الشخصية")
      .addOptions(Object.keys(RARITY_CHARACTERS).map((r) => ({ label: r, value: r })))
  );
}

function buildCharacterSelect(sessionId, position, rarity) {
  const characters = RARITY_CHARACTERS[rarity] ?? [];
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`scrim_char_select:${sessionId}:${position}`)
      .setPlaceholder(`اختر شخصيتك من ${rarity}`)
      .addOptions(characters.map((c) => ({ label: c, value: c })))
  );
}

function buildKickSelect(sessionId, session) {
  const options = POSITIONS
    .filter((p) => session.positions[p] !== null)
    .map((p) => ({ label: `${p}: ${session.positions[p].username}`, value: `${p}:${session.positions[p].userId}` }));

  if (options.length === 0) options.push({ label: "لا يوجد لاعبون", value: "none" });

  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`scrim_kick_select:${sessionId}`)
      .setPlaceholder("اختر لاعباً لطرده")
      .addOptions(options)
  );
}

// ========== انتهاء السكريم ==========
async function expireScrim(sessionId, client) {
  const session = activeScrims.get(sessionId);
  if (!session) return;

  if (session.timer) clearTimeout(session.timer);
  activeScrims.delete(sessionId);
  channelScrim.delete(session.channelId);

  try {
    const channel = await client.channels.fetch(session.channelId);
    if (channel?.isTextBased()) {
      const msg = await channel.messages.fetch(sessionId);
      await msg.edit({ content: msg.content + "\n\n~~**[ السكريم انتهى ]**~~", components: [] });
    }
  } catch (err) {
    console.error("خطأ في إنهاء السكريم:", err);
  }
}

function scheduleExpiry(sessionId, session, client) {
  if (session.timer) clearTimeout(session.timer);
  session.timer = setTimeout(() => {
    expireScrim(sessionId, client).catch(console.error);
  }, SCRIM_DURATION_MS);
}

// ========== تحديث الرسالة الرئيسية ==========
async function updateMainMessage(sessionId, session, client) {
  try {
    const channel = await client.channels.fetch(session.channelId);
    if (channel?.isTextBased()) {
      const msg = await channel.messages.fetch(sessionId);
      await msg.edit({
        content: buildScrimContent(session),
        embeds: [],
        components: buildScrimComponents(sessionId),
      });
    }
  } catch { }
}

// ========== معالجة الأوامر والتفاعلات ==========
async function handleScrimCommand(interaction) {
  const existingId = channelScrim.get(interaction.channelId);
  if (existingId) await expireScrim(existingId, interaction.client);

  const session = {
    messageId: "",
    channelId: interaction.channelId,
    hostId: interaction.user.id,
    positions: { CF: null, LW: null, RW: null, CM: null, GK: null },
    createdAt: new Date(),
    timer: null,
  };

  const response = await interaction.reply({ content: "⏳ جاري إنشاء السكريم...", withResponse: true });
  const messageId = response.resource?.message?.id;
  if (!messageId) { await interaction.editReply({ content: "❌ فشل إنشاء السكريم." }); return; }

  session.messageId = messageId;
  activeScrims.set(messageId, session);
  channelScrim.set(interaction.channelId, messageId);

  await interaction.editReply({
    content: buildScrimContent(session),
    embeds: [],
    components: buildScrimComponents(messageId),
  });

  scheduleExpiry(messageId, session, interaction.client);
}

async function handleInteraction(interaction) {
  const id = interaction.customId;

  if (id.startsWith("scrim_position:")) {
    const sessionId = id.split(":")[1];
    const session = activeScrims.get(sessionId);
    if (!session) { await interaction.reply({ content: "❌ السكريم لم يعد موجوداً.", flags: MessageFlags.Ephemeral }); return; }

    const position = interaction.values[0];
    const userId = interaction.user.id;
    const username = interaction.user.username;

    for (const pos of POSITIONS) {
      if (session.positions[pos]?.userId === userId) session.positions[pos] = null;
    }

    if (session.positions[position] !== null) {
      await interaction.reply({ content: `❌ مركز **${position}** محجوز بالفعل!`, flags: MessageFlags.Ephemeral });
      return;
    }

    session.positions[position] = { userId, username, character: null };
    await updateMainMessage(sessionId, session, interaction.client);
    await interaction.reply({
      content: `✅ اخترت مركز **${position}**! الآن اختر **فئة** شخصيتك:`,
      components: [buildRaritySelect(sessionId, position)],
      flags: MessageFlags.Ephemeral,
    });

  } else if (id.startsWith("scrim_rarity_select:")) {
    const [, sessionId, position] = id.split(":");
    const rarity = interaction.values[0];
    const session = activeScrims.get(sessionId);
    if (!session) { await interaction.update({ content: "❌ السكريم لم يعد موجوداً.", components: [] }); return; }
    await interaction.update({ content: `فئة **${rarity}** — اختر شخصيتك:`, components: [buildCharacterSelect(sessionId, position, rarity)] });

  } else if (id.startsWith("scrim_char_select:")) {
    const [, sessionId, position] = id.split(":");
    const session = activeScrims.get(sessionId);
    if (!session) { await interaction.update({ content: "❌ السكريم لم يعد موجوداً.", components: [] }); return; }

    const character = interaction.values[0];
    if (session.positions[position]?.userId !== interaction.user.id) {
      await interaction.update({ content: "❌ هذا المركز ليس لك!", components: [] }); return;
    }
    session.positions[position].character = character;
    await interaction.update({ content: `✅ اخترت **${character}** في مركز **${position}**!`, components: [] });
    await updateMainMessage(sessionId, session, interaction.client);

  } else if (id.startsWith("scrim_leave:")) {
    const sessionId = id.split(":")[1];
    const session = activeScrims.get(sessionId);
    if (!session) { await interaction.reply({ content: "❌ السكريم لم يعد موجوداً.", flags: MessageFlags.Ephemeral }); return; }

    let found = false;
    for (const pos of POSITIONS) {
      if (session.positions[pos]?.userId === interaction.user.id) { session.positions[pos] = null; found = true; }
    }
    if (!found) { await interaction.reply({ content: "❌ أنت لست في هذا السكريم!", flags: MessageFlags.Ephemeral }); return; }
    await interaction.reply({ content: "✅ غادرت السكريم.", flags: MessageFlags.Ephemeral });
    await updateMainMessage(sessionId, session, interaction.client);

  } else if (id.startsWith("scrim_kick:")) {
    const sessionId = id.split(":")[1];
    const session = activeScrims.get(sessionId);
    if (!session) { await interaction.reply({ content: "❌ السكريم لم يعد موجوداً.", flags: MessageFlags.Ephemeral }); return; }
    if (interaction.user.id !== session.hostId) { await interaction.reply({ content: "❌ فقط مضيف السكريم يمكنه طرد اللاعبين!", flags: MessageFlags.Ephemeral }); return; }
    if (!POSITIONS.some((p) => session.positions[p])) { await interaction.reply({ content: "❌ لا يوجد لاعبون.", flags: MessageFlags.Ephemeral }); return; }
    await interaction.reply({ content: "اختر اللاعب الذي تريد طرده:", components: [buildKickSelect(sessionId, session)], flags: MessageFlags.Ephemeral });

  } else if (id.startsWith("scrim_kick_select:")) {
    const sessionId = id.split(":")[1];
    const session = activeScrims.get(sessionId);
    if (!session) { await interaction.update({ content: "❌ السكريم لم يعد موجوداً.", components: [] }); return; }
    if (interaction.user.id !== session.hostId) { await interaction.update({ content: "❌ فقط مضيف السكريم!", components: [] }); return; }

    const value = interaction.values[0];
    if (value === "none") { await interaction.update({ content: "لا يوجد لاعبون.", components: [] }); return; }

    const [pos] = value.split(":");
    const kicked = session.positions[pos];
    if (!kicked) { await interaction.update({ content: "❌ اللاعب لم يعد موجوداً.", components: [] }); return; }

    session.positions[pos] = null;
    await interaction.update({ content: `✅ تم طرد **${kicked.username}** من مركز **${pos}**.`, components: [] });
    await updateMainMessage(sessionId, session, interaction.client);

  } else if (id.startsWith("scrim_change_char:")) {
    const sessionId = id.split(":")[1];
    const session = activeScrims.get(sessionId);
    if (!session) { await interaction.reply({ content: "❌ السكريم لم يعد موجوداً.", flags: MessageFlags.Ephemeral }); return; }

    let userPosition = null;
    for (const pos of POSITIONS) {
      if (session.positions[pos]?.userId === interaction.user.id) userPosition = pos;
    }
    if (!userPosition) { await interaction.reply({ content: "❌ أنت لست في هذا السكريم! اختر مركزاً أولاً.", flags: MessageFlags.Ephemeral }); return; }
    await interaction.reply({
      content: `اختر **فئة** شخصيتك الجديدة في مركز **${userPosition}**:`,
      components: [buildRaritySelect(sessionId, userPosition)],
      flags: MessageFlags.Ephemeral,
    });
  }
}

// ========== تسجيل الأوامر ==========
async function registerCommands() {
  const commands = [
    new SlashCommandBuilder()
      .setName("scrim")
      .setDescription("ابدأ سكريم جديد للعبة Blue Lock Rivals")
      .toJSON(),
  ];
  const rest = new REST().setToken(TOKEN);
  await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
  console.log("✅ تم تسجيل الأوامر بنجاح.");
}

// ========== تشغيل البوت ==========
await registerCommands();

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});

client.once(Events.ClientReady, (c) => {
  console.log(`✅ البوت جاهز: ${c.user.tag}`);
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand() && interaction.commandName === "scrim") {
      await handleScrimCommand(interaction);
    } else if (interaction.isStringSelectMenu() || interaction.isButton()) {
      await handleInteraction(interaction);
    }
  } catch (err) {
    console.error("خطأ:", err);
  }
});

await client.login(TOKEN);
