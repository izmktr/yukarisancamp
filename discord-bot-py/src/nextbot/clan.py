from __future__ import annotations
import asyncio
import datetime
import random
import re
import unicodedata
from typing import Any, cast, Callable, Awaitable

import discord

from .message_router import MessageRouter
# 推奨: モジュールごと import
from . import constants, encrypt

from .clan_member import ClanMember
from .damage_control import DamageControl
from .supabase_client import SupabaseClient

class MessageReaction():
    def __init__(
        self,
        member: ClanMember,
        addreaction: Callable[[ClanMember, discord.RawReactionActionEvent], Awaitable[bool]],
        removereaction: Callable[[ClanMember, discord.RawReactionActionEvent], Awaitable[bool]],
        deletereaction: Callable[[int], Awaitable[bool]],
    ) -> None:
        self.addreaction = addreaction
        self.removereaction = removereaction
        self.deletereaction = deletereaction
        self.member = member
        self.history_id: int | None = None
        self.selected_emoji: str | None = None
        self.action: str | None = None


class Clan(MessageRouter):
    numbermarks = [
        "\N{DIGIT ZERO}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT ONE}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT TWO}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT THREE}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT FOUR}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT FIVE}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT SIX}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT SEVEN}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT EIGHT}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT NINE}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
    ]

    emojis = [
        u"\u2705",
        "\N{DIGIT TWO}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT THREE}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT FOUR}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT FIVE}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT SIX}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT SEVEN}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT EIGHT}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        "\N{DIGIT NINE}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        u"\u274C",
    ]

    emojisoverkill = [
        u"\u2705",
        "\N{DIGIT ZERO}\N{COMBINING ENCLOSING KEYCAP}", # type: ignore
        u"\u274C",
    ]
    taskkillmark = u"\u2757"

    def __init__(
        self,
        input_channel_name: str = "凸報告",
        supabase: SupabaseClient | None = None,
        clan_id: int | None = None,
        yukalink_common_key: str = "",
        guild: discord.Guild | None = None,
    ) -> None:
        super().__init__(
            input_channel_name,
            [
                (["attack", "a", "凸", "あ"], self.Attack),
                (["c", "持"], self.ContinuesAttack),
                (["cancel", "持"], self.Cancel),
                (["tl"], self.TimelineConvert),
                (['dice', 'サイコロ', 'ダイス'], self.Dice),
                (["defeat"], self.Defeat),
                (["undefeat"], self.Undefeat),
                (['setboss'], self.SetBoss),
                (['output'], self.Output),
                (['yukalink'], self.Yukalink),
                (["register", "登録"], self.RegisterClan),
                (['setmember'], self.SetMember),
                (['memberdelete'], self.MemberDelete),
                (['reset'], self.MemberReset),
                (['dailyreset'], self.DailyReset),
                (['monthlyreset'], self.MonthlyReset),
                (['settingreload'], self.SettingReload),
                (['damagechannel'], self.DamageChannel),
                (['taskkill', 'タスキル'], self.TaskKill),
                (['bosshp'], self.BossHp)
            ],
        )
        self.members: dict[str, ClanMember] = {}

        self.dicehistory = [10, 30, 50, 70, 90]                 # ダイスが重複した値が出ないようにしたフラグ

        self.stampcheck :dict[int, int] = {}                    # スタンプの二重押し防止
        self.messagereaction : dict[int, MessageReaction] = {}
                                                                # スタンプを押したときの反応用
        self.webattackposts: dict[str, tuple[discord.Message, int, int]] = {}
                                                                # Webから開始した攻撃の代理投稿(メッセージ, ボス, sortie)
        self._bot_attack_updating: set[str] = set()             # botが攻撃の開始・終了をDBに書き込み中のメンバー

        self.supabase_data: dict[str, Any] | None = None
        self.supabase_bossstate: dict[str, Any] | None = None
        self.clanbattle_setting: dict[str, Any] | None = None
        self.supabase = supabase
        self.clan_id = clan_id
        self.yukalink_common_key = yukalink_common_key
        self.guild = guild

        self.outputchannel = None
        self._status_lock = asyncio.Lock()
        self._status_dirty = False

        self.damagecontrol = [DamageControl(self.members, bidx) for bidx in range(constants.BOSSNUMBER)]
                                                                # ダメコン用

        self.lastmessage: discord.Message | None = None

        # self.messagereaction : Dict[int, MessageReaction] = {}
                                                                # スタンプを押したときの反応用

        # self.damagechannelid = [0] * BOSSNUMBER                 # ダメコンチャンネルID

    def ApplySupabaseMember(self, row: dict[str, Any]) -> None:
        raw_memberid = row.get("memberid")
        if not isinstance(raw_memberid, (int, str)):
            return
        memberid = str(raw_memberid).strip()
        if not memberid:
            return

        member = self.members.get(memberid)
        if member is None:
            member = ClanMember(memberid)
            self.members[memberid] = member
        member.ApplyDatabaseRow(row)

    def ApplyAttackOvertimes(self, rows: list[dict[str, Any]]) -> None:
        for row in rows:
            raw_memberid = row.get("memberid")
            if not isinstance(raw_memberid, (int, str)):
                continue
            memberid = str(raw_memberid).strip()
            member = self.members.get(memberid)
            if member is None:
                continue

            raw_clanid = row.get("clanid")
            if self.clan_id is not None and isinstance(raw_clanid, (int, str)) \
                    and str(raw_clanid) != str(self.clan_id):
                continue
            member.ApplyAttackOvertimes(row)

    def LoadSupabaseMembers(self, rows: list[dict[str, Any]]) -> None:
        member_ids: set[str] = set()
        for row in rows:
            raw_memberid = row.get("memberid")
            if isinstance(raw_memberid, (int, str)) and str(raw_memberid).strip():
                member_ids.add(str(raw_memberid).strip())
            self.ApplySupabaseMember(row)
        # Keep existing objects referenced by attack reactions and damage control.
        for member_id in list(self.members):
            if member_id not in member_ids:
                del self.members[member_id]

    async def ReloadSupabaseMembers(self) -> None:
        if self.supabase is None or self.clan_id is None:
            return
        rows = await asyncio.to_thread(self.supabase.get_clan_members, self.clan_id)
        self.LoadSupabaseMembers(rows)

    def _MemberStatusSnapshot(self) -> dict[str, tuple[Any, ...]]:
        return {
            memberid: (
                member.name,
                member.mention,
                member.taskkill,
                tuple(member.attacktime),
                member.boss,
                member.sortie,
            )
            for memberid, member in self.members.items()
        }

    async def ResyncSupabaseMembers(self) -> None:
        before = self._MemberStatusSnapshot()
        await self.ReloadSupabaseMembers()
        for memberid in list(self.webattackposts):
            member = self.members.get(memberid)
            if member is None:
                await self._DeleteWebAttackPost(memberid)
            else:
                await self.SyncWebAttackPost(member, False)
        if before != self._MemberStatusSnapshot() and self.guild is not None:
            await self.OnMessageHandled(self.guild)

    async def _OnRealtimeAttackEnded(self, member: ClanMember, boss: int, finished: bool) -> None:
        if not constants.is_valid_boss(boss):
            return
        dc = self.damagecontrol[boss - 1]
        if finished:
            # 残りHPはWeb側が clan_boss_state に書き込み、そのRealtimeで反映される
            await dc.Injure(member, reduce_hp=False)
        else:
            await dc.Remove(member)
        await dc.SendResult()

    async def SyncWebAttackPost(self, member: ClanMember, started: bool) -> None:
        # Webから開始した攻撃は、凸報告に代理投稿し攻撃終了時に削除する
        tracked = self.webattackposts.get(member.id)
        if tracked is not None and tracked[1:] != (member.boss, member.sortie):
            await self._DeleteWebAttackPost(member.id)
            tracked = None

        if tracked is not None or not started or not member.IsAttack():
            return
        if member.id in self._bot_attack_updating or self.guild is None:
            return
        channel = self.FindChannel(self.guild, self.input_channel_name)
        if channel is None:
            return

        boss, sortie = member.boss, member.sortie
        text = f'{member.name}：凸{boss}{sortie if member.IsOverkill() else ""}'
        try:
            post = await channel.send(text)
        except discord.HTTPException as exc:
            print(f"Web攻撃の代理投稿に失敗しました: {member.name}: {exc!r}")
            return

        # 送信中に攻撃が終わったり、別の更新で既に投稿済みになっている場合は残さない
        if (member.boss, member.sortie) != (boss, sortie) or member.id in self.webattackposts:
            await self._DeleteMessageQuietly(post)
            return
        self.webattackposts[member.id] = (post, boss, sortie)

    async def _DeleteWebAttackPost(self, memberid: str) -> None:
        tracked = self.webattackposts.pop(memberid, None)
        if tracked is not None:
            await self._DeleteMessageQuietly(tracked[0])

    @staticmethod
    async def _DeleteMessageQuietly(message: discord.Message) -> None:
        try:
            await message.delete()
        except discord.HTTPException as exc:
            if not isinstance(exc, discord.NotFound):
                print(f"メッセージの削除に失敗しました: {message.id}: {exc!r}")

    async def _refresh_attacktime_after_history_insert(
        self,
        member: ClanMember,
        result: dict[str, Any],
    ) -> dict[str, Any]:
        if self.supabase is None or self.clan_id is None:
            return result
        attacktime = await asyncio.to_thread(
            self.supabase.refresh_clan_member_attacktime,
            self.clan_id,
            member.id,
            constants.reference_date(),
        )
        return {**result, "attacktime": attacktime}

    def LoadSupabaseBossStates(
        self,
        states: list[dict[str, Any]],
        fallback_bosshp: object,
    ) -> None:
        fallback = cast(list[object], fallback_bosshp) if isinstance(fallback_bosshp, list) else []
        states_by_boss: dict[int, dict[str, Any]] = {}
        for state in states:
            raw_boss_index = state.get("boss_index")
            if isinstance(raw_boss_index, int) and constants.is_valid_boss(raw_boss_index):
                states_by_boss[raw_boss_index] = state

        for boss_index, damage_control in enumerate(self.damagecontrol, start=1):
            state = states_by_boss.get(boss_index)
            raw_hp = state.get("current_hp") if state is not None else (
                fallback[boss_index - 1] if boss_index <= len(fallback) else None
            )
            if isinstance(raw_hp, int) and raw_hp >= 0:
                damage_control.SetBossHp(raw_hp)
            damage_control.SetBossName(self.BossLabel(boss_index))


    async def _ack(self, message: discord.Message, title: str, member: discord.Member, opt: str) -> bool:
        response = f"{member.display_name} の {title} を受け付けました"
        if opt:
            response = f"{response}: {opt}"

        try:
            await message.reply(response, mention_author=False)
        except (discord.Forbidden, discord.HTTPException):
            print(response)

        return True

    def BossLap(self, bidx : int) -> int:
        if not constants.is_valid_boss(bidx):
            return 0

        if self.supabase_data is None:
            return 0

        raw_bosslaps: object = self.supabase_data.get("bosslaps")
        if not isinstance(raw_bosslaps, list):
            return 0

        bosslaps = cast(list[object], raw_bosslaps)
        if len(bosslaps) != constants.BOSSNUMBER:
            return 0

        bosslap = bosslaps[bidx - 1]
        return bosslap if isinstance(bosslap, int) else 0

    def BossLabel(self, bidx: int) -> str:
        if not constants.is_valid_boss(bidx) or self.clanbattle_setting is None:
            return str(bidx)

        raw_bossnames: object = self.clanbattle_setting.get("bossname")
        if not isinstance(raw_bossnames, list):
            return str(bidx)

        bossnames = cast(list[object], raw_bossnames)
        if len(bossnames) != constants.BOSSNUMBER:
            return str(bidx)

        bossname = bossnames[bidx - 1]
        if not isinstance(bossname, str) or not bossname.strip():
            return str(bidx)

        return f"{bidx}:{bossname}"

    def UpdateDamageControlBossNames(self) -> None:
        for boss_index, damage_control in enumerate(self.damagecontrol, start=1):
            damage_control.SetBossName(self.BossLabel(boss_index))

    async def SetBossLap(self, bidx : int, lap : int) -> bool:
        if not constants.is_valid_boss(bidx) or lap < 1:
            return False

        if self.supabase_data is None or self.supabase is None or self.clan_id is None:
            return False

        raw_bosslaps: object = self.supabase_data.get("bosslaps")
        if not isinstance(raw_bosslaps, list):
            return False

        bosslaps = cast(list[object], raw_bosslaps).copy()
        if len(bosslaps) != constants.BOSSNUMBER:
            return False

        bosslaps[bidx - 1] = lap
        if not all(isinstance(value, int) for value in bosslaps):
            return False

        updated_bosslaps = cast(list[int], bosslaps)
        await asyncio.to_thread(
            self.supabase.update_clan_bosslaps,
            self.clan_id,
            updated_bosslaps,
        )
        self.supabase_data["bosslaps"] = updated_bosslaps
        return True

    def AddStamp(self, messageid : int):
        if messageid in self.stampcheck:
            self.stampcheck[messageid] += 1
        else:
            self.stampcheck[messageid] = 1
        return self.stampcheck[messageid]

    def RemoveStamp(self, messageid : int):
        if messageid in self.stampcheck:
            self.stampcheck[messageid] -= 1
        else:
            self.stampcheck[messageid] = 0
        return self.stampcheck[messageid]

    def emojiindex(self, emojistr : str) -> int | None:
        for idx, emoji in enumerate(self.emojis):
            if emoji == emojistr:
                return idx
        for idx, emoji in enumerate(self.emojisoverkill):
            if emoji == emojistr:
                return idx
        return None

    async def AddReaction(self, message : discord.Message, overkill: bool):
        reactemojis = self.emojis if not overkill else self.emojisoverkill

        for emoji in reactemojis:
            try:
                await message.add_reaction(emoji)
                await asyncio.sleep(0.1)
            except (discord.errors.NotFound, discord.errors.Forbidden):
                break

    def CreateAttackReaction(self, atmember : ClanMember, message : discord.Message, boss : int, sortie : int, overtime : int):
        react: MessageReaction
        attack_day = atmember.attack_day or constants.reference_date()

        def reaction_action(emoji: str) -> tuple[str, int] | None:
            if emoji == self.emojis[9]:
                return "cancel", 0
            if emoji == self.emojis[0]:
                return "complete", 0
            if overtime > 0:
                if emoji == self.numbermarks[0]:
                    return "defeat", 0
                return None
            if emoji in self.emojis[1:9]:
                index = self.emojis.index(emoji)
                return "defeat", (index + 1) * 10
            return None

        def apply_rpc_result(member: ClanMember, result: dict[str, Any]) -> None:
            member.ApplyDatabaseRow(
                {
                    "name": member.name,
                    "mention": member.mention,
                    "taskkill": member.taskkill,
                    "attacktime": result.get("attacktime"),
                    "attackdata": result.get("attackdata"),
                }
            )
            raw_bosslaps = result.get("bosslaps")
            if self.supabase_data is not None and isinstance(raw_bosslaps, list):
                self.supabase_data["bosslaps"] = raw_bosslaps

        async def addreaction(member : ClanMember, payload : discord.RawReactionActionEvent) -> bool:
            if member != atmember:
                return False

            emoji = payload.emoji.name
            action_data = reaction_action(emoji)
            if action_data is None:
                return False

            v = self.AddStamp(payload.message_id)
            if v != 1:
                return False

            action, result_overtime = action_data
            if self.supabase is None:
                self.RemoveStamp(payload.message_id)
                return False

            self._bot_attack_updating.add(member.id)
            try:
                try:
                    result = await asyncio.to_thread(
                        self.supabase.finish_clan_member_attack,
                        member.id,
                        member.name,
                        member.mention,
                        payload.message_id,
                        action,
                        result_overtime,
                        self.clan_id,
                    )
                except Exception as exc:
                    self.RemoveStamp(payload.message_id)
                    error_label = '攻撃のキャンセルに失敗しました' if action == 'cancel' else '攻撃の更新に失敗しました'
                    self.TemporaryMessage(message.channel, f'{error_label}: {exc}')
                    return False

                if action != "cancel":
                    try:
                        result = await self._refresh_attacktime_after_history_insert(member, result)
                    except Exception as exc:
                        print(f"attacktime の再計算に失敗しました: {exc}")

                apply_rpc_result(member, result)
            finally:
                self._bot_attack_updating.discard(member.id)
            raw_history_id = result.get("history_id")
            react.history_id = raw_history_id if isinstance(raw_history_id, int) else None
            react.selected_emoji = emoji
            react.action = action

            if action == "complete":
                dc = self.damagecontrol[boss - 1]
                dcm = dc.members.get(member)
                damage = dcm.damage if dcm is not None else 0
                await dc.Injure(member)
                if 0 < damage:
                    try:
                        await self.ApplyBossDamage(boss, damage, member.name)
                    except Exception as exc:
                        self.TemporaryMessage(message.channel, f'残りHPの更新に失敗しました: {exc}')
                await dc.SendResult()
            elif action == "cancel":
                await self.damagecontrol[boss - 1].Remove(member)
                await self.damagecontrol[boss - 1].SendResult()
            else:
                for attacking_member in self.members.values():
                    if attacking_member.IsAttack() and attacking_member.boss == boss:
                        attacking_member.reportlimit = constants.now_jst() + datetime.timedelta(minutes=5)
                await self.OnChangeBoss(boss)
                try:
                    await self.ResetBossHp(boss, member.name)
                except Exception as exc:
                    self.TemporaryMessage(message.channel, f'ボスHPの初期化に失敗しました: {exc}')

            if message.guild is not None:
                await self.RemoveReaction(message, 0 < overtime, message.guild.me)
            return True

        async def removereaction(member : ClanMember, payload : discord.RawReactionActionEvent) -> bool:
            if member != atmember:
                return False

            if react.selected_emoji != payload.emoji.name or react.action is None:
                return False

            v = self.RemoveStamp(payload.message_id)
            if v != 0:
                return False

            if member.attackmessage is None or member.attackmessage.id != payload.message_id:
                return False
            if self.supabase is None or self.clan_id is None:
                return False

            self._bot_attack_updating.add(member.id)
            try:
                if react.action == "cancel":
                    await asyncio.to_thread(
                        self.supabase.update_discord_clan_member_attack,
                        self.clan_id,
                        member.id,
                        member.name,
                        member.mention,
                        boss,
                        self.BossLap(boss),
                        sortie,
                        1 if overtime > 0 else 0,
                        attack_day,
                    )
                    member.Attack(boss, sortie, attack_day)
                elif react.history_id is not None:
                    result = await asyncio.to_thread(
                        self.supabase.revert_clan_member_attack,
                        member.id,
                        react.history_id,
                        self.clan_id,
                    )
                    apply_rpc_result(member, result)
                else:
                    raise RuntimeError("攻撃履歴が見つかりません")
            except Exception as exc:
                self.TemporaryMessage(message.channel, f'巻き戻しに失敗しました: {exc}')
                return True
            finally:
                self._bot_attack_updating.discard(member.id)

            react.history_id = None
            react.selected_emoji = None
            react.action = None
            await self.AddReaction(message, 0 < overtime)
            return True


        async def deletereaction(message_id: int) -> bool:
            self.messagereaction.pop(message_id, None)
            if atmember.attackmessage is None or atmember.attackmessage.id != message_id:
                return False
            atmember.attackmessage = None

            # スタンプで攻撃終了済みなら取り消す攻撃はない
            if not atmember.IsAttack() or self.supabase is None:
                return False

            try:
                result = await asyncio.to_thread(
                    self.supabase.finish_clan_member_attack,
                    atmember.id,
                    atmember.name,
                    atmember.mention,
                    message_id,
                    "cancel",
                    0,
                    self.clan_id,
                )
            except Exception as exc:
                self.TemporaryMessage(
                    message.channel,
                    f'{atmember.name} の攻撃宣言が削除されましたが、攻撃のキャンセルに失敗しました: {exc}',
                )
                return False

            apply_rpc_result(atmember, result)
            await self.damagecontrol[boss - 1].Remove(atmember)
            await self.damagecontrol[boss - 1].SendResult()
            self.TemporaryMessage(message.channel, f'{atmember.name} の攻撃宣言が削除されたため、攻撃をキャンセルしました')
            return True

        react = MessageReaction(atmember, addreaction, removereaction, deletereaction)
        return react

    async def RemoveReaction(self, message : discord.Message, overkill : bool, me : discord.Member):
        reactemojis = self.emojis if not overkill else self.emojisoverkill

        for emoji in reactemojis:
            try:
                await message.remove_reaction(emoji, me)
            except (discord.errors.NotFound, discord.errors.Forbidden):
                break

    async def DamageControlDefeat(self, boss : int):
        unfinishmember = [m.mention for m in self.members.values() if m.IsAttack() and m.boss == boss]
        bidx = boss - 1

        if 0 < len(unfinishmember):
            mentions = ' '.join(unfinishmember) + ' 戦闘を抜けて報告してください'
            await self.damagecontrol[bidx].SendFinish('%s の討伐お疲れさまです\n%s' % (self.BossLabel(boss), mentions))
        else:
            await self.damagecontrol[bidx].SendFinish('%s の討伐お疲れさまです' % (self.BossLabel(boss)))

    @staticmethod
    async def SendMessage(channel : discord.abc.Messageable, message : str):
        try:
            post = await channel.send(message)
            await asyncio.sleep(60)
            await post.delete()
        except (discord.errors.NotFound, discord.errors.Forbidden):
            pass

    def TemporaryMessage(self, channel: discord.abc.Messageable, message : str):
        asyncio.ensure_future(self.SendMessage(channel, message))

    def CheckInputChannel(self, message : discord.Message):
        channel_name = getattr(message.channel, "name", None)
        if self.input_channel_name != "" and channel_name != self.input_channel_name:
            return True
            
        return False

    def CheckNotAdministrator(self, message: discord.Message) -> bool:
        return not (
            isinstance(message.author, discord.Member)
            and message.author.guild_permissions.administrator
        )

    def CheckNotMasterAdministrator(self, clan : ClanMember, message : discord.Message):
        return False

    def IsAttackableBoss(self, bidx : int):
        if not constants.is_valid_boss(bidx):
            return False

        bosslaps = [self.BossLap(index) for index in range(1, constants.BOSSNUMBER + 1)]
        minlap = min(bosslaps)
        if minlap + 1 < self.BossLap(bidx):
            return False

        return True

    async def AttackCheck(self, message : discord.Message, member : ClanMember, bidx : int):
        if self.CheckInputChannel(message):
            self.TemporaryMessage(message.channel, '%s のチャンネルで発言してください' % constants.INPUT_CHANNEL) # type: ignore
            return True

        if not self.IsAttackableBoss(bidx):
            self.TemporaryMessage(message.channel, '攻撃できないボスです')
            return True

        if member.IsAttack():
            self.TemporaryMessage(message.channel, 'すでに凸があります 前の凸を無効にするにはcancelと入力してください')
            return True

        return False

    def GetMember(self, user: int | str) -> ClanMember | None:
        memberid = str(user)
        if memberid not in self.members:
            return None

        return self.members[memberid]

    async def Attack(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        cmember = self.GetMember(message.author.id)
        if cmember is None:
            self.TemporaryMessage(message.channel, '登録されていません 登録するにはregisterと入力してください')
            return False

        if cmember.IsAttack():
            self.TemporaryMessage(message.channel, 'すでに凸があります 前の凸を無効にするにはcancelと入力してください')
            return False

        try:
            if not re.fullmatch(r'\d{1,2}', opt):
                raise ValueError
            num = int(opt)
            boss = num if num < 10 else num // 10
            sortie = 0 if num < 10 else num % 10

            if not constants.is_valid_boss(boss) or (
                len(opt) == 2 and not constants.is_valid_sortie(sortie)
            ):
                raise ValueError
        except ValueError:
            self.TemporaryMessage(message.channel, '「凸5」 のように発言してください')
            return False

        overattack = 0
        if sortie == 0:
            if cmember.FirstSoriteNum() == 0:
                self.TemporaryMessage(message.channel, '新規凸がありません')
                return False
            
            sortie = cmember.SortieCount() + 1
        else:
            if cmember.attacktime[sortie - 1] is None or cmember.attacktime[sortie - 1] == 0:
                self.TemporaryMessage(message.channel, '持ち越しではありません')
                return False
            overattack = 1

        error = await self.AttackCheck(message, cmember, boss)
        if error:
            return False

        attack_day = constants.reference_date()
        if self.supabase is not None and self.clan_id is not None:
            self._bot_attack_updating.add(cmember.id)
            try:
                await asyncio.to_thread(
                    self.supabase.update_discord_clan_member_attack,
                    self.clan_id,
                    member.id,
                    member.display_name,
                    member.mention,
                    boss,
                    self.BossLap(boss),
                    sortie,
                    overattack,
                    attack_day,
                )
            except Exception as exc:
                self.TemporaryMessage(message.channel, f'攻撃の開始に失敗しました: {exc}')
                return False
            finally:
                self._bot_attack_updating.discard(cmember.id)

        cmember.Attack(boss, sortie, attack_day)
        cmember.name = member.display_name
        cmember.mention = member.mention
        cmember.UpdateActive()
        if cmember.attackmessage is not None:
            self.messagereaction.pop(cmember.attackmessage.id, None)
        cmember.attackmessage = message

        overtime = cmember.attacktime[sortie - 1] if overattack else 0
        self.messagereaction[message.id] = self.CreateAttackReaction(
            cmember,
            message,
            boss,
            sortie,
            overtime or 0,
        )

        if cmember.HasTaskKill(constants.reference_date()):
            await message.add_reaction(self.taskkillmark)

        await self.AddReaction(message, bool(overattack))

        return True

    async def ContinuesAttack(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        return await self._ack(message, "ContinuesAttack", member, opt)

    async def Cancel(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        cmember = self.GetMember(member.id)
        if cmember is None or not cmember.IsAttack():
            self.TemporaryMessage(message.channel, 'クラバトに参加していません')
            return False

        if self.supabase is None:
            self.TemporaryMessage(message.channel, 'Supabaseが設定されていません')
            return False

        attack_boss = cmember.boss
        attack_message = cmember.attackmessage
        attack_message_id = (
            attack_message.id
            if attack_message is not None
            else message.id
        )
        try:
            result = await asyncio.to_thread(
                self.supabase.finish_clan_member_attack,
                cmember.id,
                cmember.name,
                cmember.mention,
                attack_message_id,
                'cancel',
                0,
                self.clan_id,
            )
        except Exception as exc:
            self.TemporaryMessage(message.channel, f'攻撃のキャンセルに失敗しました: {exc}')
            return False

        cmember.ApplyDatabaseRow(
            {
                'name': cmember.name,
                'mention': cmember.mention,
                'taskkill': cmember.taskkill,
                'attacktime': result.get('attacktime'),
                'attackdata': result.get('attackdata'),
            }
        )
        raw_bosslaps = result.get('bosslaps')
        if self.supabase_data is not None and isinstance(raw_bosslaps, list):
            self.supabase_data['bosslaps'] = raw_bosslaps

        if constants.is_valid_boss(attack_boss):
            await self.damagecontrol[attack_boss - 1].Remove(cmember)
            await self.damagecontrol[attack_boss - 1].SendResult()

        if attack_message is not None:
            self.messagereaction.pop(attack_message.id, None)
            if attack_message.guild is not None:
                await self.RemoveReaction(attack_message, False, attack_message.guild.me)
        cmember.attackmessage = None
        self.TemporaryMessage(message.channel, '攻撃をキャンセルしました')

        return True

    async def TimelineConvert(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        lines = opt.splitlines(True)

        if not lines:
            self.TemporaryMessage(message.channel, '持ち越し時間を入力してください')
            return False

        tm = re.match(r'\d+', lines[0])
        if tm is None:
            self.TemporaryMessage(message.channel, '持ち越し時間を入力してください')
            return False

        overtime = int(tm.group())
        result = '持ち越し時間:%d秒\n' % overtime

        lines = lines[1:]

        for line in lines:
            offset = 0
            while True:
                m = re.search(r'(\d+)([:：])(\d+)', line[offset:])
                if m is None:
                    result += line[offset:]
                    break

                x = max(int(m.group(1)) * 60 + int(m.group(3)) - (90 - overtime), 0)
                if 0 < offset or 0 < x:
                    result += line[offset:offset + m.start()] + '%d:%02d' % (x // 60, x % 60)
                    offset += m.end()
                else:
                    break
        
        await message.channel.send('```' + result + '```')

        return False

    async def Dice(self, message: discord.Message, member: discord.Member, opt: str) -> bool:

        while True:
            rndstar = int(random.random() * 100 + 1)
            if rndstar not in self.dicehistory:
                if len(self.dicehistory) >= 5:
                    self.dicehistory = self.dicehistory[1:]
                self.dicehistory.append(rndstar)
                break

        await message.channel.send('%s %s %d' % (message.author.display_name, chr(int(0x1F3B2)), rndstar))

        return True

    async def Yukalink(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        if message.guild is None or self.supabase is None or self.clan_id is None:
            return False

        try:
            random_value = encrypt.decrypt(opt, self.yukalink_common_key).strip()
        except ValueError:
            self.TemporaryMessage(message.channel, '連携コードが正しくありません。Web画面から再生成してください')
            return False

        reply_key = encrypt.encrypt(
            ','.join([random_value, str(message.guild.id), str(message.author.id)]),
            self.yukalink_common_key,
        )
        text = f"以下のコードをWebに入力して下さい\n```\n{reply_key}\n```"
        admin = not self.CheckNotAdministrator(message)

        # supabaseのpublic.clan_membersに自分自身の情報を登録
        try:
            await asyncio.to_thread(
                self.supabase.insert_discord_clan_member_if_missing,
                self.clan_id,
                member.id,
                member.display_name,
                member.mention,
                constants.reference_date(),
                "leader" if admin else "member",
            )
        except Exception as exc:
            self.TemporaryMessage(message.channel, f'クラン登録に失敗しました: {exc}')
            return False
        await self.ReloadSupabaseMembers()

        self.TemporaryMessage(message.channel, text)
        return False

    async def Encrypt(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        # Implementation for the Encrypt command
        print(f"Encrypt command received from {member.display_name}: [{opt}] [{self.yukalink_common_key}]")
        reply_key = encrypt.encrypt(opt, self.yukalink_common_key)

        reverse = encrypt.decrypt(reply_key, self.yukalink_common_key)
        text = f"```\n{reply_key}\n{reverse}\n```"


        self.TemporaryMessage(message.channel, text)
        return False

    async def RegisterClan(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        if self.supabase_data is None or self.supabase is None or self.clan_id is None:
            return False

        admin = not self.CheckNotAdministrator(message)

        # supabaseのpublic.clan_membersに自分自身の情報を登録
        await asyncio.to_thread(
            self.supabase.insert_discord_clan_member_if_missing,
            self.clan_id,
            member.id,
            member.display_name,
            member.mention,
            constants.reference_date(),
            "leader" if admin else "member",
        )
        await self.ReloadSupabaseMembers()

        memberid = str(member.id)
        clan_member = self.members.get(memberid)
        if clan_member is None:
            clan_member = ClanMember(memberid)
            self.members[memberid] = clan_member
        clan_member.name = member.display_name
        clan_member.mention = member.mention
        clan_member.UpdateActive()

        self.TemporaryMessage(message.channel, 'クランに登録しました')

        return False

    async def SetMember(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        if self.CheckNotAdministrator(message):
            self.TemporaryMessage(message.channel, 'setmember は管理者のみ実行できます')
            return False

        if self.supabase_data is None or self.supabase is None or self.clan_id is None or message.guild is None:
            return False

        role_name = opt.strip()
        if not role_name:
            self.TemporaryMessage(message.channel, 'setmember [ロール名] でロールが付いたメンバーを全員登録します')
            return False

        guild = message.guild
        role = message.role_mentions[0] if message.role_mentions else discord.utils.get(guild.roles, name=role_name)
        if role is None:
            self.TemporaryMessage(message.channel, f'ロール「{role_name}」が見つかりません')
            return False

        targets = [
            target
            async for target in guild.fetch_members(limit=None)
            if not target.bot and any(member_role.id == role.id for member_role in target.roles)
        ]
        if not targets:
            self.TemporaryMessage(message.channel, f'ロール「{role.name}」が付いたメンバーがいません')
            return False

        existing_ids = set(self.members.keys())
        reference_day = constants.reference_date()
        failed: list[str] = []
        for target in targets:
            try:
                await asyncio.to_thread(
                    self.supabase.insert_discord_clan_member_if_missing,
                    self.clan_id,
                    target.id,
                    target.display_name,
                    target.mention,
                    reference_day,
                    "leader" if target.guild_permissions.administrator else "member",
                )
            except Exception as exc:
                print(f"setmember の登録に失敗しました: {target.display_name} ({target.id}): {exc}")
                failed.append(target.display_name)

        await self.ReloadSupabaseMembers()

        for target in targets:
            clan_member = self.members.get(str(target.id))
            if clan_member is None:
                continue
            clan_member.name = target.display_name
            clan_member.mention = target.mention

        added = [target for target in targets if str(target.id) not in existing_ids and str(target.id) in self.members]
        text = f'ロール「{role.name}」のメンバー {len(targets)} 人中 {len(added)} 人を新規登録しました'
        if failed:
            text += f'\n登録に失敗: {", ".join(failed)}'
        self.TemporaryMessage(message.channel, text)

        return True

    def FindMember(self, name: str) -> ClanMember | None:
        for clan_member in self.members.values():
            if clan_member.name == name:
                return clan_member
        return None

    async def MemberDelete(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        if self.CheckNotAdministrator(message) or self.supabase is None or self.clan_id is None:
            return False

        clan_member = self.FindMember(opt)
        if clan_member is not None:
            try:
                deleted = await asyncio.to_thread(
                    self.supabase.delete_discord_clan_member,
                    self.clan_id,
                    clan_member.id,
                )
            except Exception as exc:
                self.TemporaryMessage(message.channel, f'メンバーの削除に失敗しました: {exc}')
                return False

            if not deleted:
                self.TemporaryMessage(message.channel, 'Databaseにメンバーが見つかりません')
                return False

            del self.members[clan_member.id]
            self.TemporaryMessage(message.channel, '%s を消しました' % clan_member.name)
            return True

        # メンバーが見つからなかった場合の処理

        self.TemporaryMessage(message.channel, 'メンバーがいません')
        return False

    async def MemberReset(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        # 自分がメンバーに入っているか
        clan_member = self.GetMember(member.id)
        if clan_member is None:
            self.TemporaryMessage(message.channel, 'あなたはクランのメンバーではありません')
            return False

        # supabaseのmember情報もリセット
        if self.supabase is not None and self.clan_id is not None:
            try:
                await asyncio.to_thread(
                    self.supabase.reset_discord_clan_member,
                    self.clan_id,
                    clan_member.id,
                )
            except Exception as exc:
                self.TemporaryMessage(message.channel, f'メンバー情報のリセットに失敗しました: {exc}')
                return False


        # 今日のattack_historiesも削除
        if self.supabase is not None and self.clan_id is not None:
            try:
                await asyncio.to_thread(
                    self.supabase.delete_today_attack_histories,
                    self.clan_id,
                    clan_member.id,
                        constants.reference_date(),
                )
            except Exception as exc:
                self.TemporaryMessage(message.channel, f'今日の攻撃履歴の削除に失敗しました: {exc}')
                return False

            # メンバー情報をリセット
            clan_member.Reset()

        self.TemporaryMessage(message.channel, 'メンバー情報をリセットしました')
        return True

    async def DailyReset(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        return True
    async def MonthlyReset(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        return True

    async def SettingReload(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        if self.supabase is None:
            self.TemporaryMessage(message.channel, 'Supabaseが設定されていません')
            return False

        try:
            setting = await asyncio.to_thread(self.supabase.get_clanbattle_setting)
        except Exception as exc:
            self.TemporaryMessage(message.channel, f'設定の再読み込みに失敗しました: {exc}')
            return False

        self.clanbattle_setting = setting
        self.UpdateDamageControlBossNames()
        self.TemporaryMessage(message.channel, '設定を再読み込みしました')
        return True

    def ResetMemberAttacktimes(self) -> None:
        for clan_member in self.members.values():
            clan_member.attacktime = [None] * constants.MAX_SORTIE

    async def ResetDailyAttacks(self) -> None:
        self.ResetMemberAttacktimes()

    async def ResetMemberAttacktimesInDatabase(self) -> None:
        if self.supabase is None or self.clan_id is None:
            return
        await asyncio.to_thread(self.supabase.reset_clan_members_attacktime, self.clan_id)

    async def ResetBosslaps(self) -> None:
        bosslaps = [1] * constants.BOSSNUMBER
        if self.supabase is not None and self.clan_id is not None:
            await asyncio.to_thread(self.supabase.update_clan_bosslaps, self.clan_id, bosslaps)
        if self.supabase_data is not None:
            self.supabase_data["bosslaps"] = bosslaps

    async def ResetLastMessage(self) -> None:
        self.lastmessage = None

    async def RequestResult(self, shtime: datetime.datetime) -> None:
        for member in self.members.values():
            if member.reportlimit is not None and not member.IsAttack():
                member.reportlimit = None
            if member.reportlimit is not None and member.reportlimit < shtime:
                member.reportlimit = None
                message = '%s 凸結果の報告をお願いします' % member.mention
                await self.SendNotice(message)

    async def SendNotice(self, text: str) -> None:
        guild = self.guild
        if guild is None:
            return
        channel = self.FindChannel(guild, self.input_channel_name)
        if channel is None:
            print(f"通知チャンネル '{self.input_channel_name}' が見つかりません: {guild.name}")
            return
        try:
            await channel.send(text)
        except (discord.Forbidden, discord.HTTPException) as exc:
            print(f"通知の送信に失敗しました: {guild.name}: {exc}")

    def DiscordData(self) -> dict[str, Any]:
        return {
            'damagecontrol': [dc.ChannelId() for dc in self.damagecontrol]
        }

    def ApplyDiscordData(self, raw_discord_data: object) -> None:
        discord_data = (
            cast(dict[str, object], raw_discord_data)
            if isinstance(raw_discord_data, dict)
            else {}
        )
        raw_channel_ids = discord_data.get('damagecontrol')
        channel_ids = (
            cast(list[object], raw_channel_ids)
            if isinstance(raw_channel_ids, list)
            else []
        )

        for index, damage_control in enumerate(self.damagecontrol):
            channel_id = channel_ids[index] if index < len(channel_ids) else 0
            if self.guild is None or not isinstance(channel_id, int) or channel_id == 0:
                damage_control.SetChannel(None)
                continue

            channel = self.guild.get_channel(channel_id)
            damage_control.SetChannel(
                channel if isinstance(channel, discord.TextChannel) else None
            )

    async def SaveDiscordData(self) -> None:
        if self.supabase is None or self.clan_id is None:
            return

        await asyncio.to_thread(
            self.supabase.update_clan_discord_data,
            self.clan_id,
            self.DiscordData(),
        )

    async def DamageChannel(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        try:
            if not isinstance(message.channel, discord.TextChannel):
                self.TemporaryMessage(message.channel, 'テキストチャンネルで実行してください')
                return False

            if opt == '':
                result = ''
                for i, dc in enumerate(self.damagecontrol):
                    if dc.channel is None:
                        result += '%d: None\n' % (i + 1)
                    else:
                        result += '%d: %s\n' % (i + 1, dc.channel.name)
                await message.channel.send(result)

                return False

            if opt == 'all':
                for dc in self.damagecontrol:
                    dc.SetChannel(message.channel)
                await self.SaveDiscordData()
                self.TemporaryMessage(message.channel, 'チャンネルを設定しました')
                return True

            if opt == 'reset':
                for dc in self.damagecontrol:
                    dc.SetChannel(None)
                await self.SaveDiscordData()
                self.TemporaryMessage(message.channel, 'チャンネルをリセットしました')
                return False

            bidx = int(opt)
            if constants.is_valid_boss(bidx):
                self.damagecontrol[bidx - 1].SetChannel(message.channel)
                await self.SaveDiscordData()
                self.TemporaryMessage(message.channel, 'チャンネルを設定しました')
                return True
            else:
                raise ValueError
        except ValueError:
            self.TemporaryMessage(message.channel, '数字が読み取れません')
            return False

        return True

    async def TaskKill(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        cmember = self.GetMember(message.author.id)
        if cmember is None:
            self.TemporaryMessage(message.channel, 'メンバーに参加していません')
            return False

        if self.supabase is None or self.clan_id is None:
            self.TemporaryMessage(message.channel, 'Supabaseが設定されていません')
            return False

        base_date = constants.reference_date()
        try:
            await asyncio.to_thread(
                self.supabase.update_clan_member_taskkill,
                self.clan_id,
                cmember.id,
                base_date,
            )
        except Exception as exc:
            self.TemporaryMessage(message.channel, f'タスキルの更新に失敗しました: {exc}')
            return False

        cmember.taskkill = base_date
        await message.add_reaction(self.taskkillmark)

        return True

    async def BossHp(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        status_str: str = ''
        bossnames = (
            cast(list[object], self.clanbattle_setting.get('bossname'))
            if self.clanbattle_setting is not None
            and isinstance(self.clanbattle_setting.get('bossname'), list)
            else []
        )
        bosshp = (
            cast(list[object], self.clanbattle_setting.get('bossHp'))
            if self.clanbattle_setting is not None
            and isinstance(self.clanbattle_setting.get('bossHp'), list)
            else []
        )

        for bidx in range(1, constants.BOSSNUMBER + 1):
            bossname = (
                bossnames[bidx - 1]
                if bidx <= len(bossnames) and isinstance(bossnames[bidx - 1], str)
                else f'ボス{bidx}'
            )
            max_hp = (
                bosshp[bidx - 1]
                if bidx <= len(bosshp) and isinstance(bosshp[bidx - 1], int)
                else 0
            )
            status_str += f'{bossname}:{self.damagecontrol[bidx - 1].remainhp}/{max_hp}\n'
        await message.channel.send(status_str)
        return False

    async def Defeat(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        # optのbossindexのlapを増やし、supabaseのpublic.clansのbosslapsを更新

        if self.supabase_data is None or self.supabase is None or self.clan_id is None:
            return False

        try:
            num = int(opt)
            bidx = num if num < 10 else num // 10

            if not constants.is_valid_boss(bidx):
                raise ValueError
        except ValueError:
            self.TemporaryMessage(message.channel, '「defeat 5」 のように発言してください')
            return False

        if not self.IsAttackableBoss(bidx):
            self.TemporaryMessage(message.channel, 'このボスは討伐済みに出来ません')
            return False
        
        newlap = self.BossLap(bidx) + 1
        await self.SetBossLap(bidx, newlap)
        self.TemporaryMessage(message.channel, f'{self.BossLabel(bidx)}の周回数を{newlap}に更新しました') 

        await self.OnChangeBoss(bidx)
        try:
            await self.ResetBossHp(bidx, member.display_name)
        except Exception as exc:
            self.TemporaryMessage(message.channel, f'ボスHPの初期化に失敗しました: {exc}')

        return True

    async def Undefeat(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        # optのbossindexのlapを減らし、supabaseのpublic.clansのbosslapsを更新
        if self.supabase_data is None or self.supabase is None or self.clan_id is None:
            return False

        try:
            num = int(opt)
            bidx = num if num < 10 else num // 10

            if not constants.is_valid_boss(bidx):
                raise ValueError
        except ValueError:
            self.TemporaryMessage(message.channel, '「undefeat 5」 のように発言してください')
            return False

        newlap = self.BossLap(bidx) - 1
        maxlap = max(self.BossLap(index) for index in range(1, constants.BOSSNUMBER + 1))
        if newlap < maxlap - 1:
            self.TemporaryMessage(message.channel, f'{self.BossLabel(bidx)}の周回数を減らすことはできません')
            return False

        if newlap < 1:
            self.TemporaryMessage(message.channel, f'{self.BossLabel(bidx)}の周回数を減らすことはできません')
            return False
        result = await self.SetBossLap(bidx, newlap)

        if not result:
            self.TemporaryMessage(message.channel, f'更新時にエラーが発生しました')
            return False
        self.TemporaryMessage(message.channel, f'{self.BossLabel(bidx)}の周回数を{newlap}に更新しました') 

        await self.OnChangeBoss(bidx)

        return True

    async def SetBoss(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        if self.supabase_data is None or self.supabase is None or self.clan_id is None:
            return False

        old_bosslaps = self.supabase_data.get("bosslaps") if self.supabase_data else None

        try:
            sp = opt.split(' ')
            if len(sp) != constants.BOSSNUMBER:
                raise ValueError

            data = [int(s) - 1 for s in sp]
            minlap = min([m for m in data if 0 <= m])
            overlap = minlap + 1 if minlap + 2 in constants.LevelUpLap else minlap + 2

            if len([m for m in data if overlap < m]):
                self.TemporaryMessage(message.channel, '周回数がおかしいデータがあります')
                return False

            bosslaps = [m + 1 if 0 <= m else overlap + 1 for m in data]

            await asyncio.to_thread(
                self.supabase.update_clan_bosslaps,
                self.clan_id,
                bosslaps,
            )
            self.TemporaryMessage(message.channel, 'ボスを設定しました')

            self.supabase_data["bosslaps"] = bosslaps

            # ボス変更通知を出す
            for i in range(0, constants.BOSSNUMBER):
                if old_bosslaps and old_bosslaps[i] != bosslaps[i]:
                    await self.OnChangeBoss(i + 1)

        except ValueError:
            self.TemporaryMessage(message.channel, 'setboss [ボス周回数] × 5 でボスの周回数を設定します(0は未出現)\n例)setboss 5 4 0 0 4')

        return True

    async def Output(self, message: discord.Message, member: discord.Member, opt: str) -> bool:
        return True

    async def OnRawReactionAdd(self, payload: discord.RawReactionActionEvent) -> bool:
        member = self.GetMember(payload.user_id)
        reaction = self.messagereaction.get(payload.message_id)
        if member is None or reaction is None:
            return False
        handled = await reaction.addreaction(member, payload)
        if handled and self.guild is not None:
            await self.OnMessageHandled(self.guild)
        return handled

    async def OnRawReactionRemove(self, payload: discord.RawReactionActionEvent) -> bool:
        member = self.GetMember(payload.user_id)
        reaction = self.messagereaction.get(payload.message_id)
        if member is None or reaction is None:
            return False
        handled = await reaction.removereaction(member, payload)
        if handled and self.guild is not None:
            await self.OnMessageHandled(self.guild)
        return handled

    async def OnAttackMessageDeleted(self, message_id: int) -> bool:
        for memberid, tracked in list(self.webattackposts.items()):
            if tracked[0].id == message_id:
                del self.webattackposts[memberid]
                return False

        reaction = self.messagereaction.get(message_id)
        if reaction is None:
            return False
        handled = await reaction.deletereaction(message_id)
        if handled and self.guild is not None:
            await self.OnMessageHandled(self.guild)
        return handled

    def MinLap(self) -> int:
        if self.supabase_data is None:
            return 0

        raw_bosslaps: object = self.supabase_data.get("bosslaps")
        if not isinstance(raw_bosslaps, list):
            return 0

        bosslaps = cast(list[object], raw_bosslaps)
        if len(bosslaps) != constants.BOSSNUMBER:
            return 0

        minlap = min((lap for lap in bosslaps if isinstance(lap, int)), default=0)
        return minlap

    def NumberMark(self, l : list[int]):
        return [self.numbermarks[i] for i in l]

    def StatusBoss(self):
        s = ''
        minlap = self.MinLap()

        bosses = range(1, constants.BOSSNUMBER + 1)

        s += 'ボス情報 '
        bossmark = self.NumberMark([bidx for bidx in bosses if self.BossLap(bidx) == minlap])
        s += '%d周 %s' % (minlap, ' '.join(bossmark))

        if (minlap + 1) not in constants.LevelUpLap:
            bossmark = self.NumberMark([bidx for bidx in bosses if self.BossLap(bidx) == minlap + 1])
            if 0 < len(bossmark):
                s += ' / %d周 %s' % (minlap + 1, ' '.join(bossmark))

        level = sum(1 for lap in constants.LevelUpLap if lap <= minlap)
        if level < len(constants.LevelUpLap):
            s += ' %d周から%d段階目' % (constants.LevelUpLap[level], level + 2)

        return s + '\n'

    def StatusAttack(self):
        attacklist : list[list[ClanMember]] = [ [] for _i in range(constants.BOSSNUMBER) ]
        for member in self.members.values():
            if member.IsAttack() and member.attack_day in ("", constants.reference_date()):
                bidx = member.AttackBoss()
                attacklist[bidx - 1].append(member)

        if sum([len(m) for m in attacklist]) == 0 : return ''

        s = '攻撃中\n'
        for at in attacklist:
            if 0 < len(at):
                namelist = [m.DecoName('nOTv') for m in at]
                s += '%s %d人 %s\n' % (self.numbermarks[at[0].AttackBoss()], len(at), ' '.join(namelist))

        return s

    def StatusOverkill(self):
        s = ''
        tstr = ['フル', '長', '中', '短']
        time = [0] * len(tstr)

        for m in self.members.values():
            for t in m.attacktime:
                if t is not None and 0 < t:
                    if t == 90: time[0] += 1
                    elif 70 <= t: time[1] += 1
                    elif 40 <= t: time[2] += 1
                    else: time[3] += 1

        if 0 < sum(time):
            s += '持越 '
            s += '  '.join(['%s:%d' % (tstr[i], time[i]) for i in range(len(tstr)) if 0 < time[i] ])
            s += '\n'

        return s

    def StatusMemberList(self):
        s = ''
        
        fulllist : list[list[ClanMember]] = [[] for _i in range(constants.MAX_SORTIE + 1) ]

        for m in self.members.values():
            if not m.DayFinish():
                fulllist[m.SortieCount()].append(m)

        for i, mem in enumerate(fulllist):
            if 0 < len(mem):
                s += '**残%d凸 %d人**\n' % (constants.MAX_SORTIE - i, len(mem))
                s += '  '.join([m.DecoName('nXT') for m in mem]) + '\n'
        
        unfinish = sum([len(m) for m in fulllist])
        if len(self.members) != unfinish:
            membernum = len(self.members)
            s += '**完凸 %d人/%d人(%d凸/%d凸)**\n' % (membernum - unfinish, membernum, self.TotalSortieCount(), membernum * constants.MAX_SORTIE)
        
        return s

    def TotalSortieCount(self) -> int:
        return sum(member.SortieCount() for member in self.members.values())

    def Status(self) -> str:
        s = ''

        s += self.StatusBoss()
        s += self.StatusAttack()
        s += self.StatusOverkill()

        s += '\n' + self.StatusMemberList()

        return s
    
    async def OnSupabaseUpdateClans(self, old_data: dict[str, Any], new_data: dict[str, Any]) -> None:
        old_bosslaps : list[int] = self.supabase_data.get('bosslaps', []) if self.supabase_data else []
        new_bosslaps = new_data.get('bosslaps', [])

        if len(new_bosslaps) == 0:
            return

        change  = False
        for boss in range(len(new_bosslaps)):
            if old_bosslaps[boss] != new_bosslaps[boss]:
                # Handle the change in bosslaps here
                # self.ChangeBoss(boss + 1)
                change = True

        if change and self.guild is not None:
            await self.OnMessageHandled(self.guild)

            for boss in range(len(new_bosslaps)):
                if old_bosslaps[boss] != new_bosslaps[boss]:
                    await self.OnChangeBoss(boss + 1)

        self.supabase_data = new_data

    async def OnSupabaseUpdateClanMembers(self, old_data: dict[str, Any], new_data: dict[str, Any]) -> None:
        if new_data:
            raw_memberid = new_data.get("memberid")
            if not isinstance(raw_memberid, (int, str)):
                return
            memberid = str(raw_memberid).strip()
            if not memberid:
                return
            member = self.members.get(memberid)
            old_dc_input = None if member is None else (member.boss, member.sortie, member.damage, member.message)
            old_state = None if member is None else (
                member.name,
                member.mention,
                member.taskkill,
                tuple(member.attacktime),
                member.boss,
                member.sortie,
            )
            self.ApplySupabaseMember(new_data)
            member = self.members.get(memberid)
            new_state = None if member is None else (
                member.name,
                member.mention,
                member.taskkill,
                tuple(member.attacktime),
                member.boss,
                member.sortie,
            )
            if old_state != new_state and self.guild is not None:
                await self.OnMessageHandled(self.guild)

            if member is not None:
                started = (old_state is None or old_state[5] == -1) and member.IsAttack()
                await self.SyncWebAttackPost(member, started)

            if member is not None and old_state is not None and new_state is not None \
                    and old_state[5] != -1 and not member.IsAttack() \
                    and member.id not in self._bot_attack_updating:
                # 完了・討伐は履歴が増えて attacktime が変わる。変わらなければキャンセル
                await self._OnRealtimeAttackEnded(member, old_state[4], old_state[3] != new_state[3])

            new_dc_input = None if member is None else (member.boss, member.sortie, member.damage, member.message)
            # 討伐でダメコンを終了した後、攻撃中メンバーの無関係な更新で次周分が復活しないよう、
            # ダメージ・コメント・攻撃開始に変化があった時だけ反映する
            if member is not None and member.IsAttack() and old_dc_input != new_dc_input:
                dc = self.damagecontrol[member.boss - 1]
                if member.damage > 0 or len(member.message) > 0:
                    dc.SetDamage(member, member.damage, member.message)
                    dc.active = True
                    await dc.SendResult()
                elif member in dc.members and dc.members[member].status == 0:
                    del dc.members[member]
                    await dc.SendResult()

            return

        raw_memberid = old_data.get("memberid")
        if isinstance(raw_memberid, (int, str)):
            memberid = str(raw_memberid).strip()
            if not memberid:
                return
            await self._DeleteWebAttackPost(memberid)
            removed = self.members.pop(memberid, None)
            if removed is not None and self.guild is not None:
                await self.OnMessageHandled(self.guild)


    async def OnSupabaseUpdateClanBossState(self, old_data: dict[str, Any], new_data: dict[str, Any]) -> None:
        boss : int | None = new_data.get("boss_index") if new_data else None
        hp : int | None = new_data.get("current_hp") if new_data else None

        if boss is not None and hp is not None:
            dc = self.damagecontrol[boss - 1]
            dc.remainhp = hp
            await dc.SendResult()


    def FindChannel(self, guild: discord.Guild, name: str) -> discord.TextChannel | None:
        normalized_name = unicodedata.normalize("NFKC", name).strip()
        for channel in guild.text_channels:
            channel_name = unicodedata.normalize("NFKC", channel.name).strip()
            if channel_name == normalized_name:
                return channel
        return None

    async def OnMessageHandled(self, guild: discord.Guild) -> None:
        # 投稿中に来た更新要求は取りこぼさず、投稿完了後に最新状態でもう一度投稿する
        self._status_dirty = True
        if self._status_lock.locked():
            return

        async with self._status_lock:
            while self._status_dirty:
                self._status_dirty = False
                try:
                    await self._PostStatus(guild)
                except Exception as exc:
                    print(f"状況報告の更新に失敗しました: {self.clan_id}: {exc}")

    async def _PostStatus(self, guild: discord.Guild) -> None:
        if self.outputchannel is None:
            self.outputchannel = self.FindChannel(guild, constants.OUTPUT_CHANNEL)
        if self.outputchannel is None:
            return

        if self.lastmessage is not None:
            try:
                await self.lastmessage.delete()
            except (discord.errors.NotFound, discord.errors.Forbidden):
                pass
            self.lastmessage = None

        try:
            self.lastmessage = await self.outputchannel.send(self.Status())
        except discord.errors.Forbidden as exc:
            permissions = self.outputchannel.permissions_for(guild.me)
            print(
                "Forbidden when sending to "
                f"#{self.outputchannel.name}: status={exc.status}, code={exc.code}, "
                f"message={exc.text}, view_channel={getattr(permissions, 'view_channel', None)}, "
                f"send_messages={getattr(permissions, 'send_messages', None)}"
            )
            self.outputchannel = None

    async def on_message(
        self,
        message: discord.Message,
        member: discord.Member,
        bot_user: discord.ClientUser | None,
    ) -> bool:
        handled = await super().on_message(message, member, bot_user)

        if isinstance(message.channel, discord.TextChannel) and any(
            damage_control.channel == message.channel
            for damage_control in self.damagecontrol
        ):
            await self.OnMessageDamageChannel(message, member)

        return handled

    async def OnChangeBoss(self, boss: int) -> None:
        await self.DamageControlDefeat(boss)

    def _BossHpSetting(self, boss: int) -> tuple[str, int]:
        if self.clanbattle_setting is None:
            return '', 0
        raw_yearmonth = self.clanbattle_setting.get('yearmonth')
        raw_bosshp = self.clanbattle_setting.get('bossHp')
        yearmonth = raw_yearmonth if isinstance(raw_yearmonth, str) else ''
        bosshp = cast(list[object], raw_bosshp) if isinstance(raw_bosshp, list) else []
        raw_max_hp = bosshp[boss - 1] if 0 < boss <= len(bosshp) else None
        max_hp = raw_max_hp if isinstance(raw_max_hp, int) else 0
        return yearmonth, max_hp

    async def ResetBossHp(self, boss: int, updated_by: str) -> None:
        _, max_hp = self._BossHpSetting(boss)
        self.damagecontrol[boss - 1].SetBossHp(max_hp)
        await self.SaveBossHp(boss, max_hp, updated_by)

    async def SaveBossHp(self, boss: int, current_hp: int, updated_by: str) -> None:
        yearmonth, max_hp = self._BossHpSetting(boss)
        if self.supabase is None or self.clan_id is None or not yearmonth:
            return
        await asyncio.to_thread(
            self.supabase.update_clan_boss_state_current_hp,
            self.clan_id,
            yearmonth,
            boss,
            current_hp,
            max_hp,
            updated_by,
        )

    async def ApplyBossDamage(self, boss: int, damage: int, updated_by: str) -> None:
        # 減算は DB 側で行い、手元の残りHPは Realtime で届く値に任せる
        yearmonth, max_hp = self._BossHpSetting(boss)
        if self.supabase is None or self.clan_id is None or not yearmonth:
            return
        await asyncio.to_thread(
            self.supabase.apply_clan_boss_damage,
            self.clan_id,
            yearmonth,
            boss,
            damage,
            max_hp,
            updated_by,
        )

    async def OnMessageDamageChannel(self,  message: discord.Message, member: discord.Member) -> None:
        dc = await self.DamageChannelMessage(message, member)
        if dc is not None:
            # ダメージとコメントをsupabaseに送信
            cmember = self.GetMember(member.id)
            if cmember is not None:
                dcm = dc.members.get(cmember)
                if dcm is not None and self.supabase is not None and self.clan_id is not None:
                    try:
                        await asyncio.to_thread(
                            self.supabase.update_clan_member_damage_message,
                            self.clan_id,
                            cmember.id,
                            dcm.damage,
                            dcm.message,
                        )
                    except Exception as exc:
                        self.TemporaryMessage(message.channel, f'ダメージの更新に失敗しました: {exc}')

            await dc.SendResult()

    async def DamageChannelMessage(self,  message: discord.Message, member: discord.Member) -> DamageControl | None:
        # 残りHP入力
        explicit_hp = re.fullmatch(r'(?:残り|remain)\s+(\d+)\s+(\d+)\s*', message.content)
        m = re.match(r'([@＠])([\s　]*)(\d+)', message.content)
        if explicit_hp or m:
            dclist = [dc for dc in self.damagecontrol if dc.channel == message.channel]
            if explicit_hp:
                boss = int(explicit_hp.group(1))
                dc = next((dc for dc in dclist if dc.bossindex + 1 == boss), None)
                if dc is None:
                    self.TemporaryMessage(message.channel, '指定したボスはこのダメコンチャンネルに設定されていません')
                    return None
                remainhp = int(explicit_hp.group(2))
            elif m is not None:
                remainhp = int(m.group(3))
                if len(dclist) == 1:
                    dc = dclist[0]
                else:
                    actlist = [dc for dc in dclist if dc.active]
                    if len(actlist) == 1:
                        dc = actlist[0]
                    else:
                        self.TemporaryMessage(message.channel, 'ボスが確定しません')
                        return None
            else:
                return None

            dc.RemainHp(remainhp)

            #supabaseに残りHPを送信
            if self.supabase is not None and self.clan_id is not None:
                yearmonth, max_hp = self._BossHpSetting(dc.bossindex + 1)
                if yearmonth:
                    try:
                        await asyncio.to_thread(
                            self.supabase.update_clan_boss_state_current_hp,
                            self.clan_id,
                            yearmonth,
                            dc.bossindex + 1,
                            remainhp,
                            max_hp,
                            member.display_name,
                        )
                    except Exception as exc:
                        self.TemporaryMessage(message.channel, f'残りHPの更新に失敗しました: {exc}')

            return dc

        cmember = self.GetMember(member.id)
        if cmember is None:
            return None

        boss = cmember.AttackBoss()
        if boss == 0:
            return None
        if self.damagecontrol[boss - 1].channel != message.channel:
            return None


    # ダメージ入力
        if cmember.IsAttack():
            dc = self.damagecontrol[boss - 1]
            if dc.channel is None or dc.channel != message.channel:
                return None

            m = re.match(r'(\d+[sS秒ｓＳ])([\s　]*)(\d+)([^\d]*.*)', message.content)
            if m:
                damage = int(m.group(3))
                comment = str.strip(m.group(1) + m.group(4))
                dc.Damage(cmember, damage, comment)
                return dc

            m = re.match(r'(\d\d\d+)[+＋](\d\d+)([^\d]*.*)', message.content)
            if m:
                damage = int(m.group(1)) + int(m.group(2))
                comment = str.strip(m.group(3))
                dc.Damage(cmember, damage, comment)
                return dc

            m = re.match(r'(\d\d\d+)([^\d]*.*)', message.content)
            if m:
                damage = int(m.group(1))
                comment = str.strip(m.group(2))
                dc.Damage(cmember, damage, comment)
                return dc

            m = re.match(r'([xXｘＸ×])([\s　]*)([\d]*)([^\d]*.*)', message.content)
            if m:
                damage = int(m.group(3)) if 0 < len(m.group(3)) else 0
                comment = "\u2620" + m.group(4).strip()
                dc.Damage(cmember, damage, comment)
                return dc
        return None

