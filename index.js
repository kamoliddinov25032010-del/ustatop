// ustatop-bot/index.js
require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

const bot = new Telegraf(process.env.BOT_TOKEN);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const WEBSITE_URL = 'https://ustatop-live.surge.sh';

const userStates = {};

async function getUser(telegramId) {
  const { data } = await supabase.from('users').select('*').eq('telegram_id', telegramId).maybeSingle();
  return data;
}

const getRoleName = (role) => {
  const roles = { 'customer': 'Mijoz', 'worker': 'Usta', 'seller': 'Do\'kon', 'admin': 'Admin' };
  return roles[role] || role;
};

const getInlineMenu = (role, token = null) => {
  const finalUrl = token ? `${WEBSITE_URL}?token=${token}` : WEBSITE_URL;
  return Markup.inlineKeyboard([
    [{ text: '👤 Profilim', callback_data: 'menu_profile' }, { text: '💎 Premium', callback_data: 'menu_premium' }],
    [{ text: '🚀 Saytga kirish (Mini App)', web_app: { url: finalUrl } }]
  ]);
};

bot.start(async (ctx) => {
  const payload = ctx.startPayload; // Saytdan kelgan 6 xonali kod

  if (payload) {
    try {
      const { data: req, error } = await supabase.from('auth_requests').select('*').eq('code', payload).maybeSingle();
      if (error || !req) return ctx.reply("❌ Bu kod eskirgan yoki topilmadi. Saytdan qaytadan kod oling.");

      if (req.status === 'approved') {
        return ctx.reply("✅ Bu kod allaqachon tasdiqlangan. Saytingizga o'tavering!");
      }

      const token = crypto.randomBytes(16).toString('hex');
      const phone = req.phone;
      const last9 = phone.slice(-9);

      let { data: existingUsers } = await supabase.from('users').select('*').ilike('phone', `%${last9}%`).limit(1);
      let user = existingUsers && existingUsers.length > 0 ? existingUsers[0] : null;

      if (!user) {
        const { data: newUser, error: cErr } = await supabase.from('users').insert([{
          telegram_id: ctx.from.id, 
          name: ctx.from.first_name || 'Foydalanuvchi', 
          phone: phone, 
          role: 'customer', 
          auth_token: token,
          verification_status: 'approved'
        }]).select().single();
        
        if (cErr) throw cErr;
        user = newUser;
      } else {
        await supabase.from('users').update({ auth_token: token, telegram_id: ctx.from.id }).eq('id', user.id);
      }

      // Bazadagi so'rovni APPROVED qilamiz va tokenni yozamiz
      await supabase.from('auth_requests').update({ 
        status: 'approved', 
        auth_token: token 
      }).eq('id', req.id);

      return ctx.reply(
        `✅ <b>Muvaffaqiyatli tasdiqlandi!</b>\n\nQurilmangiz avtomatik tarzda tasdiqni qabul qildi. Saytga o'tishingiz mumkin.`,
        { parse_mode: 'HTML', ...getInlineMenu(user.role, token) }
      );
    } catch (err) {
      console.error("Auth tasdiqlash xatosi:", err);
      return ctx.reply("⚠️ Tizimda xatolik yuz berdi. Qaytadan urinib ko'ring.");
    }
  }

  const user = await getUser(ctx.from.id);
  if (user && user.phone) {
    return ctx.reply(`Assalomu alaykum, <b>${user.name}</b>! 👋\nRolingiz: ${getRoleName(user.role)}`, { parse_mode: 'HTML', ...getInlineMenu(user.role, user.auth_token) });
  }
  
  ctx.reply(`Assalomu alaykum! Tizimga kirish uchun telefon raqamingizni yuboring:`, 
    Markup.keyboard([[Markup.button.contactRequest('📱 Telefon raqamni yuborish')]]).resize());
});

bot.on('contact', async (ctx) => {
  const phone = ctx.message.contact.phone_number;
  const telegramId = ctx.from.id;
  const name = ctx.from.first_name;

  let user = await getUser(telegramId);
  if (!user) {
    const initialToken = crypto.randomBytes(16).toString('hex');
    await supabase.from('users').insert([{ 
      telegram_id: telegramId, name, phone, role: 'customer', auth_token: initialToken, verification_status: 'approved' 
    }]);
    ctx.reply(`Rahmat! Tizimga qo'shildingiz.`, getInlineMenu('customer', initialToken));
  } else {
    await supabase.from('users').update({ phone }).eq('telegram_id', telegramId);
    ctx.reply(`Telefon raqamingiz yangilandi.`, getInlineMenu(user.role, user.auth_token));
  }
});

bot.launch().then(() => console.log('🤖 Bot ishga tushdi!'));
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
