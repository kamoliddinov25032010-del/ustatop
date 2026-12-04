// ustatop-bot/index.js
require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

const bot = new Telegraf(process.env.BOT_TOKEN);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const ADMIN_ID = process.env.ADMIN_ID || 7695822564;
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
  const menu = [
    [
      { text: '👤 Profilim', callback_data: 'menu_profile' },
      { text: '💎 Premium', callback_data: 'menu_premium' }
    ],
    [
      { text: '🔄 Rolni o\'zgartirish', callback_data: 'menu_change_role' },
      { text: '🔑 Mening Parolim', callback_data: 'menu_pin' }
    ],
    [
      { text: '📞 Yordam', callback_data: 'menu_support' }
    ]
  ];
  
  if (role === 'worker' || role === 'seller') {
    menu.push([{ text: '🛡️ Pasport yuklash (KYC)', callback_data: 'menu_kyc' }]);
  }
  
  if (role === 'admin') {
    menu.push([{ text: '🛠 Admin Panel', callback_data: 'menu_admin' }]);
  }

  const finalUrl = token ? `${WEBSITE_URL}?token=${token}` : WEBSITE_URL;
  menu.push([{ text: '🚀 Saytga kirish (Mini App)', web_app: { url: finalUrl } }]);

  return Markup.inlineKeyboard(menu);
};

bot.use(async (ctx, next) => {
  if (ctx.from && ctx.from.id) {
    const user = await getUser(ctx.from.id);
    if (user && user.is_banned) {
      return ctx.reply('🚫 Sizning akkauntingiz qoidabuzarlik uchun bloklangan. Yordam uchun @ustatoping ga yozing.');
    }
  }
  return next();
});

bot.start(async (ctx) => {
  const payload = ctx.startPayload; 

  if (payload) {
    try {
      const { data: req, error } = await supabase.from('auth_requests').select('*').eq('code', payload).maybeSingle();
      if (error || !req) return ctx.reply("❌ Kod topilmadi yoki eskirgan.");

      const token = crypto.randomBytes(16).toString('hex');
      const last9 = req.phone.replace(/\D/g, '').slice(-9);
      
      let { data: existingUsers } = await supabase.from('users').select('*').ilike('phone', `%${last9}%`).limit(1);
      let user = existingUsers && existingUsers.length > 0 ? existingUsers[0] : null;

      if (!user) {
        const { data: newUser, error: cErr } = await supabase.from('users').insert([{
          telegram_id: ctx.from.id, 
          name: ctx.from.first_name, 
          phone: req.phone, 
          role: 'customer', 
          auth_token: token,
          verification_status: 'approved'
        }]).select().single();
        
        if (cErr) {
          console.error("User yaratishda xato:", cErr);
          return ctx.reply("❌ Foydalanuvchi yaratishda xatolik yuz berdi.");
        }
        user = newUser;
      } else {
        await supabase.from('users').update({ auth_token: token, telegram_id: ctx.from.id }).eq('id', user.id);
      }

      await supabase.from('auth_requests').update({ status: 'approved', auth_token: token }).eq('id', req.id);

      return ctx.reply(
        `✅ <b>Muvaffaqiyatli tasdiqlandi!</b>\n\nEndi saytga qaytib, <b>"Tekshirish"</b> tugmasini bosing yoki pastdagi <b>"🚀 Saytga kirish"</b> tugmasini bosing.`,
        { parse_mode: 'HTML', ...getInlineMenu(user.role, token) }
      );
    } catch (err) {
      console.error("Auth xatosi:", err);
      return ctx.reply("⚠️ Serverda xatolik yuz berdi. Keyinroq urinib ko'ring.");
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
    const initialPin = Math.floor(100000 + Math.random() * 900000).toString();
    const initialToken = crypto.randomBytes(16).toString('hex');
    
    await supabase.from('users').insert([{ 
      telegram_id: telegramId, name, phone, role: 'customer', auth_pin: initialPin, auth_token: initialToken, verification_status: 'approved' 
    }]);
    
    ctx.reply(`Rahmat! Tizimga qo'shildingiz. 🙋‍♂️\n\n🔐 <b>Parolingiz:</b> <code>${initialPin}</code>`, { parse_mode: 'HTML' });
    ctx.reply(`Yo'nalishni tanlang:`, Markup.inlineKeyboard([
      [{ text: '🙋 Mijoz', callback_data: 'select_role_customer' }],
      [{ text: '👷 Usta', callback_data: 'select_role_worker' }],
      [{ text: '🏪 Do\'kon', callback_data: 'select_role_seller' }]
    ]));
  } else {
    await supabase.from('users').update({ phone }).eq('telegram_id', telegramId);
    ctx.reply(`Telefon yangilandi.`, getInlineMenu(user.role, user.auth_token));
  }
});

bot.action('menu_profile', async (ctx) => {
  const user = await getUser(ctx.from.id);
  if (!user) return ctx.answerCbQuery('Xatolik');
  let statusText = user.role === 'customer' ? '✅ Mijoz' : (user.verification_status === 'approved' ? '✅ Tasdiqlangan' : '⏳ Kutilmoqda');
  ctx.reply(`<b>👤 Profilingiz:</b>\n\nIsm: ${user.name}\nRol: <b>${getRoleName(user.role)}</b>\nHolat: ${statusText}\nBalans: ${(user.wallet_balance || 0).toLocaleString()} so'm`, { parse_mode: 'HTML' });
  ctx.answerCbQuery();
});

bot.action('menu_pin', async (ctx) => {
  const user = await getUser(ctx.from.id);
  ctx.reply(`🔐 <b>Sizning doimiy kirish parolingiz:</b> <code>${user?.auth_pin || 'Mavjud emas'}</code>`, { parse_mode: 'HTML' });
  ctx.answerCbQuery();
});

bot.action('menu_support', async (ctx) => {
  ctx.reply(`📞 +998 88 982 22 27\n✈️ @ustatoping`, { parse_mode: 'HTML' });
  ctx.answerCbQuery();
});

bot.action('menu_kyc', async (ctx) => {
  ctx.reply(`KYC uchun pasport yoki ID karta rasmini yuboring:`, Markup.keyboard([['🛡️ Pasport yuklash (KYC)']]).resize());
  ctx.answerCbQuery();
});

bot.action('menu_change_role', async (ctx) => {
  ctx.reply(`Rolni tanlang:`, Markup.inlineKeyboard([
    [{ text: '🙋 Mijoz', callback_data: 'select_role_customer' }],
    [{ text: '👷 Usta', callback_data: 'select_role_worker' }],
    [{ text: '🏪 Do\'kon', callback_data: 'select_role_seller' }]
  ]));
  ctx.answerCbQuery();
});

bot.action(/select_role_(.+)/, async (ctx) => {
  const role = ctx.match[1];
  await supabase.from('users').update({ role, verification_status: role === 'customer' ? 'approved' : 'pending' }).eq('telegram_id', ctx.from.id);
  ctx.editMessageText(`✅ Rol o'zgartirildi: ${getRoleName(role)}`, { parse_mode: 'HTML' });
});

bot.hears('🛡️ Pasport yuklash (KYC)', async (ctx) => {
  userStates[ctx.from.id] = 'waiting_for_id';
  ctx.reply(`Pasport yoki ID karta rasmini yuboring:`);
});

bot.on('photo', async (ctx) => {
  const state = userStates[ctx.from.id];
  if (!state) return;
  const user = await getUser(ctx.from.id);
  const photo = ctx.message.photo[ctx.message.photo.length - 1];
  
  try {
    const fileLink = await ctx.telegram.getFileLink(photo.file_id);
    const response = await fetch(fileLink.href);
    const buffer = Buffer.from(await response.arrayBuffer());
    const fileName = `${user.id}_${Date.now()}.jpg`;

    await supabase.storage.from('verifications').upload(fileName, buffer, { contentType: 'image/jpeg' });
    const { data: publicUrlData } = supabase.storage.from('verifications').getPublicUrl(fileName);

    await supabase.from('users').update({ id_card_url: publicUrlData.publicUrl, verification_status: 'pending' }).eq('id', user.id);
    delete userStates[ctx.from.id];
    ctx.reply(`✅ Hujjat qabul qilindi va tekshiruvga yuborildi!`);
  } catch (err) {
    ctx.reply('❌ Xatolik yuz berdi.');
  }
});

// Realtime notifications listener (Tugallandi)
supabase.channel('custom-all-channel')
  .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications' }, async (payload) => {
    const notif = payload.new;
    if (notif && notif.user_id) {
      const { data: usr } = await supabase.from('users').select('telegram_id').eq('id', notif.user_id).maybeSingle();
      if (usr && usr.telegram_id) {
        try {
          await bot.telegram.sendMessage(usr.telegram_id, `🔔 <b>${notif.title}</b>\n\n${notif.message}`, { parse_mode: 'HTML' });
        } catch (e) {
          console.error("Telegram xabar yuborishda xato:", e);
        }
      }
    }
  })
.subscribe();

bot.launch().then(() => console.log('🤖 Bot ishga tushdi!'));
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
