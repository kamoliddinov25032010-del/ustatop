// ustatop-bot/index.js
require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

const requiredEnv = ['BOT_TOKEN', 'SUPABASE_URL', 'SUPABASE_KEY'];
const missingEnv = requiredEnv.filter((key) => !process.env[key]);
if (missingEnv.length) {
  throw new Error(`Missing required environment variables: ${missingEnv.join(', ')}`);
}

const bot = new Telegraf(process.env.BOT_TOKEN);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const WEBSITE_URL = process.env.WEBSITE_URL || 'https://ustatop-live.surge.sh';
const AUTH_CODE_TTL_MS = 10 * 60 * 1000;

// A process-local lock prevents the same Telegram account from processing two
// requests at once. The database status update below is also conditional.
const requestsBeingProcessed = new Set();

function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 9) digits = `998${digits}`;
  if (digits.length === 10 && digits.startsWith('0')) digits = `998${digits.slice(1)}`;
  return digits;
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function getRoleName(role) {
  const roles = { customer: 'Mijoz', worker: 'Usta', seller: "Do'kon", admin: 'Admin' };
  return roles[role] || 'Foydalanuvchi';
}

function getInlineMenu(token = null) {
  // Keep the existing website integration. The website currently reads the
  // token query parameter, so changing this requires a coordinated frontend change.
  const finalUrl = token
    ? `${WEBSITE_URL}?token=${encodeURIComponent(token)}`
    : WEBSITE_URL;
  return Markup.inlineKeyboard([
    [
      { text: '👤 Profilim', callback_data: 'menu_profile' },
      { text: '💎 Premium', callback_data: 'menu_premium' },
    ],
    [{ text: '🚀 Saytga kirish (Mini App)', web_app: { url: finalUrl } }],
  ]);
}

async function getUser(telegramId) {
  const { data, error } = await supabase
    .from('users')
    .select('id, name, role, phone, telegram_id, auth_token, is_banned')
    .eq('telegram_id', telegramId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function findUserForPhone(phone, telegramId) {
  // Prefer an existing Telegram link. Never silently take over an account
  // already linked to a different Telegram account.
  const linkedUser = await getUser(telegramId);
  if (linkedUser) {
    if (normalizePhone(linkedUser.phone) !== phone) {
      throw new Error('Bu Telegram hisobidagi telefon raqami tasdiqlash so‘rovidagiga mos kelmadi.');
    }
    return linkedUser;
  }

  const suffix = phone.slice(-9);
  const { data, error } = await supabase
    .from('users')
    .select('id, name, role, phone, telegram_id, auth_token, is_banned')
    .ilike('phone', `%${suffix}%`)
    .limit(10);
  if (error) throw error;

  const matches = (data || []).filter((candidate) => normalizePhone(candidate.phone) === phone);
  if (matches.length > 1) {
    throw new Error('Bu telefon raqamiga bir nechta profil mos keldi. Yordam xizmatiga murojaat qiling.');
  }
  const user = matches[0] || null;
  if (user?.telegram_id && String(user.telegram_id) !== String(telegramId)) {
    throw new Error('Bu profil boshqa Telegram hisobiga bog‘langan.');
  }
  return user;
}

async function processLoginRequest(ctx, payload) {
  if (!/^\d{6}$/.test(payload)) {
    await ctx.reply('❌ Tasdiqlash kodi noto‘g‘ri. Saytdan yangi kod oling.');
    return;
  }

  const lockKey = `${ctx.from.id}:${payload}`;
  if (requestsBeingProcessed.has(lockKey)) {
    await ctx.reply('⏳ So‘rovingiz tekshirilmoqda. Bir oz kuting.');
    return;
  }
  requestsBeingProcessed.add(lockKey);

  let claimedRequestId = null;
  let changedUser = null;
  let createdUserId = null;
  const oldUserValues = {};

  try {
    const { data: req, error: requestError } = await supabase
      .from('auth_requests')
      .select('id, phone, code, status, auth_token, created_at')
      .eq('code', payload)
      .limit(2);
    if (requestError) throw requestError;

    if (!req || req.length === 0) {
      await ctx.reply('❌ Bu kod topilmadi. Saytdan qaytadan kod oling.');
      return;
    }
    if (req.length > 1) {
      await ctx.reply('❌ Kod takrorlangan. Saytdan yangi kod oling.');
      return;
    }

    const authRequest = req[0];
    if (authRequest.status === 'approved') {
      await ctx.reply('✅ Bu kod allaqachon tasdiqlangan. Saytga qayting.');
      return;
    }
    if (authRequest.status !== 'pending') {
      await ctx.reply('❌ Bu kod faol emas. Saytdan qaytadan kod oling.');
      return;
    }

    const createdAt = authRequest.created_at ? new Date(authRequest.created_at).getTime() : 0;
    if (!createdAt || Date.now() - createdAt > AUTH_CODE_TTL_MS || createdAt > Date.now() + 60_000) {
      await supabase.from('auth_requests').update({ status: 'expired' })
        .eq('id', authRequest.id).eq('status', 'pending');
      await ctx.reply('⌛ Kod muddati tugagan. Saytdan yangi kod oling.');
      return;
    }

    const normalizedPhone = normalizePhone(authRequest.phone);
    if (!/^998\d{9}$/.test(normalizedPhone)) {
      await ctx.reply('❌ Telefon raqam formati noto‘g‘ri. Saytda +998 bilan qayta kiriting.');
      return;
    }

    // Claim this request before changing a user. This prevents two bot updates
    // from issuing two tokens for the same pending code at the same time.
    const { data: claimed, error: claimError } = await supabase
      .from('auth_requests')
      .update({ status: 'processing' })
      .eq('id', authRequest.id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle();
    if (claimError) throw claimError;
    if (!claimed) {
      await ctx.reply('❌ Bu kod boshqa so‘rovda ishlatilgan yoki muddati tugagan. Saytdan yangi kod oling.');
      return;
    }
    claimedRequestId = authRequest.id;

    const user = await findUserForPhone(normalizedPhone, ctx.from.id);
    if (user?.is_banned) throw new Error('Bu profil vaqtincha bloklangan. Yordam xizmatiga murojaat qiling.');

    const token = crypto.randomBytes(32).toString('hex');
    if (user) {
      oldUserValues.id = user.id;
      oldUserValues.auth_token = user.auth_token;
      oldUserValues.telegram_id = user.telegram_id;
      oldUserValues.phone = user.phone;
      changedUser = user;

      const { error: updateUserError } = await supabase
        .from('users')
        .update({ auth_token: token, telegram_id: ctx.from.id })
        .eq('id', user.id);
      if (updateUserError) throw updateUserError;
    } else {
      const { data: newUser, error: createUserError } = await supabase
        .from('users')
        .insert([{
          telegram_id: ctx.from.id,
          name: ctx.from.first_name || 'Foydalanuvchi',
          phone: normalizedPhone,
          role: 'customer',
          auth_token: token,
          verification_status: 'approved',
        }])
        .select('id, name, role, phone, telegram_id, auth_token, is_banned')
        .single();
      if (createUserError) throw createUserError;
      changedUser = newUser;
      createdUserId = newUser.id;
    }

    const { data: approved, error: approveError } = await supabase
      .from('auth_requests')
      .update({ status: 'approved', auth_token: token })
      .eq('id', authRequest.id)
      .eq('status', 'processing')
      .select('id')
      .maybeSingle();
    if (approveError) throw approveError;
    if (!approved) throw new Error('Tasdiqlash so‘rovi yakunlanmadi.');

    await ctx.reply(
      '✅ <b>Kirish tasdiqlandi!</b> Saytga qayting — profil avtomatik ochilishi kerak.',
      { parse_mode: 'HTML', ...getInlineMenu(token) },
    );
  } catch (error) {
    console.error('Auth tasdiqlash xatosi:', error.message || error);

    // Best-effort rollback so that an incomplete login does not leave a
    // processing request or invalidate a user's previous token.
    if (createdUserId) {
      const { error: deleteError } = await supabase.from('users').delete().eq('id', createdUserId);
      if (deleteError) console.error('Yangi profilni bekor qilish xatosi:', deleteError.message);
    } else if (changedUser?.id) {
      const { error: rollbackError } = await supabase.from('users').update({
        auth_token: oldUserValues.auth_token,
        telegram_id: oldUserValues.telegram_id,
        phone: oldUserValues.phone,
      }).eq('id', oldUserValues.id);
      if (rollbackError) console.error('Profilni tiklash xatosi:', rollbackError.message);
    }

    if (claimedRequestId) {
      const { error: resetError } = await supabase.from('auth_requests')
        .update({ status: 'pending' })
        .eq('id', claimedRequestId)
        .eq('status', 'processing');
      if (resetError) console.error('Auth so‘rovini tiklash xatosi:', resetError.message);
    }

    await ctx.reply(`⚠️ Kirishni tasdiqlab bo‘lmadi: ${escapeHtml(error.message || 'Noma’lum xatolik')}`);
  } finally {
    requestsBeingProcessed.delete(lockKey);
  }
}

bot.start(async (ctx) => {
  try {
    const payload = ctx.startPayload;
    if (payload) return await processLoginRequest(ctx, payload);

    const user = await getUser(ctx.from.id);
    if (user && user.phone) {
      const greetingName = escapeHtml(user.name || 'Foydalanuvchi');
      return ctx.reply(
        `Assalomu alaykum, <b>${greetingName}</b>! 👋\nRolingiz: ${getRoleName(user.role)}`,
        { parse_mode: 'HTML', ...getInlineMenu(user.auth_token) },
      );
    }

    return ctx.reply(
      'Assalomu alaykum! Tizimga kirish uchun telefon raqamingizni yuboring:',
      Markup.keyboard([[Markup.button.contactRequest('📱 Telefon raqamni yuborish')]]).resize(),
    );
  } catch (error) {
    console.error('/start xatosi:', error.message || error);
    return ctx.reply('⚠️ Botda vaqtinchalik xatolik yuz berdi. Birozdan so‘ng qayta urinib ko‘ring.');
  }
});

bot.on('contact', async (ctx) => {
  try {
    const contact = ctx.message.contact;
    if (!contact || !contact.phone_number) {
      return ctx.reply('❌ Telefon raqami kelmadi. Tugma orqali qayta yuboring.');
    }
    // Do not accept another person's forwarded/shared contact as proof of identity.
    if (contact.user_id && String(contact.user_id) !== String(ctx.from.id)) {
      return ctx.reply('❌ Faqat o‘zingizning telefon raqamingizni yuboring.');
    }

    const phone = normalizePhone(contact.phone_number);
    if (!/^998\d{9}$/.test(phone)) {
      return ctx.reply('❌ O‘zbekiston telefon raqami formati noto‘g‘ri.');
    }

    const existingUser = await getUser(ctx.from.id);
    if (!existingUser) {
      const initialToken = crypto.randomBytes(32).toString('hex');
      const { data: newUser, error } = await supabase.from('users').insert([{
        telegram_id: ctx.from.id,
        name: ctx.from.first_name || 'Foydalanuvchi',
        phone,
        role: 'customer',
        auth_token: initialToken,
        verification_status: 'approved',
      }]).select('id, role, auth_token').single();
      if (error) throw error;
      return ctx.reply('✅ Rahmat! Hisobingiz yaratildi.', getInlineMenu(newUser.auth_token));
    }

    const { error } = await supabase.from('users')
      .update({ phone })
      .eq('telegram_id', ctx.from.id);
    if (error) throw error;
    return ctx.reply('✅ Telefon raqamingiz yangilandi.', getInlineMenu(existingUser.auth_token));
  } catch (error) {
    console.error('Telefon kontaktini saqlash xatosi:', error.message || error);
    return ctx.reply('⚠️ Telefon raqamini saqlab bo‘lmadi. Birozdan so‘ng qayta urinib ko‘ring.');
  }
});

bot.catch((error) => {
  console.error('Telegram bot xatosi:', error.message || error);
});

bot.launch()
  .then(() => console.log('🤖 Bot ishga tushdi!'))
  .catch((error) => {
    console.error('Botni ishga tushirib bo‘lmadi:', error.message || error);
    process.exitCode = 1;
  });

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
